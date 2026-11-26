#!/usr/bin/env node

import * as path from 'node:path';
import * as fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { version: SERVER_VERSION } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'),
) as { version: string };

// All environment variables are injected via MCP JSON config (env field).
// See .env.example for the full list of supported variables.

import {
  createMcpServer,
  setSessionManager,
  setKnowledgeStore,
  KNOWLEDGE_DIR,
  LIMITS,
  schemas,
  createErrorResponse,
  createSuccessResponse,
  ErrorCodes,
  getSessionManager,
  getTargetLabel,
  validateTargetSelection,
  TIMEOUTS,
  type ErrorCode,
} from '@tronlink/tronlink-mcp-core';
import { RedactingKnowledgeStore, withToolInput } from './knowledge-store.js';
import { TronLinkWallet, runWithRequestSignal, isRequestCancelled, DEFAULT_CONFIRM_TIMEOUT_MS } from './wallet.js';
import { getWalletToolDefinitions } from './wallet-tools.js';
import { PageTurns } from './page-turns.js';
import { TronLinkSessionManager, withFreshRefs } from './session-manager.js';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright';
import { TronLinkStateSnapshotCapability } from './capabilities/state-snapshot.js';
import { TronLinkMultiSigCapability } from './capabilities/multisig.js';
import { OutcomeUnknownError, TronLinkOnChainCapability, withoutFailurePrefix } from './capabilities/on-chain.js';
import { registerFlows } from './flows/index.js';
import { AMOUNT_FIELD, RECIPIENT_FIELD } from './flows/transfer-trx.js';

/**
 * TronLink MCP Server
 *
 * Signing is delegated to the TronLink browser wallet via tronlink-signer.
 * Private keys never leave TronLink; every signature is confirmed by the
 * user on a local approval page.
 *
 * See .env.example for the full list of supported variables.
 */

const TRON_NETWORKS = ['mainnet', 'nile', 'shasta'];

/**
 * Resolve the TRON network string.
 *
 * TronLink is switched to this network before signing, so it must match the
 * node the transactions are built against. Priority:
 *   1. TL_NETWORK (explicit: mainnet | nile | shasta)
 *   2. The TronGrid URL, when configured — it is the node transactions go to,
 *      so the other service URLs are not consulted
 *   3. Keyword in the other service URLs
 *   4. mainnet
 */
function resolveTronNetwork(
  logger: (msg: string) => void,
  tronGridUrl: string | undefined,
  otherUrls: Array<string | undefined>,
): string {
  const fromKeyword = (url: string): string | undefined => {
    const lower = url.toLowerCase();
    if (lower.includes('nile')) return 'tron:nile';
    if (lower.includes('shasta')) return 'tron:shasta';
    if (/(^|[/.])api\.trongrid\.io/.test(lower)) return 'tron:mainnet';
    return undefined;
  };

  const explicit = process.env.TL_NETWORK?.trim().toLowerCase();
  if (explicit) {
    if (!TRON_NETWORKS.includes(explicit)) {
      throw new Error(`Invalid TL_NETWORK: "${process.env.TL_NETWORK}". Must be one of: ${TRON_NETWORKS.join(', ')}`);
    }
    const network = `tron:${explicit}`;
    const fromUrl = tronGridUrl ? fromKeyword(tronGridUrl) : undefined;
    if (fromUrl && fromUrl !== network) {
      logger(
        `WARNING: TL_NETWORK=${explicit} but TL_TRONGRID_URL looks like ${fromUrl.slice('tron:'.length)}. ` +
        'Transactions are built on that node while TronLink is switched to TL_NETWORK — check the configuration.',
      );
    }
    return network;
  }

  if (tronGridUrl) {
    const detected = fromKeyword(tronGridUrl);
    if (detected) return detected;
    logger(
      'WARNING: could not detect the network from TL_TRONGRID_URL — assuming mainnet. ' +
      'Set TL_NETWORK (mainnet | nile | shasta) if this is wrong.',
    );
    return 'tron:mainnet';
  }

  for (const url of otherUrls) {
    const detected = url && fromKeyword(url);
    if (detected) return detected;
  }
  return 'tron:mainnet';
}

/** Core's "capability missing" message still refers to a private-key variable this server does not use. */
const ON_CHAIN_NOT_CONFIGURED_MESSAGE =
  'On-chain capability not available. Set TL_TRONGRID_URL to enable the on-chain tools; ' +
  'transactions are signed by the TronLink browser wallet (no private key is configured).';

/** Parse TL_SWAP_MAX_SLIPPAGE (percent). Must stay well below 100, where a swap loses all price protection. */
function resolveMaxSlippage(): number | undefined {
  const raw = process.env.TL_SWAP_MAX_SLIPPAGE?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  // The lower bound matches the smallest slippage a swap may request
  if (!Number.isFinite(value) || value < 0.01 || value > 50) {
    throw new Error(`Invalid TL_SWAP_MAX_SLIPPAGE: "${raw}". Must be a percentage between 0.01 and 50.`);
  }
  return value;
}

/**
 * Parse TL_CONFIRM_TIMEOUT (seconds): how long a signature request waits for
 * the user's confirmation. Capped by tronlink-signer's own 5-minute limit.
 */
function resolveConfirmTimeoutMs(): number {
  const raw = process.env.TL_CONFIRM_TIMEOUT?.trim();
  if (!raw) return DEFAULT_CONFIRM_TIMEOUT_MS;
  const seconds = Number(raw);
  const maxSeconds = DEFAULT_CONFIRM_TIMEOUT_MS / 1000;
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > maxSeconds) {
    throw new Error(`Invalid TL_CONFIRM_TIMEOUT: "${raw}". Must be a whole number of seconds between 30 and ${maxSeconds}.`);
  }
  return seconds * 1000;
}

/** The part of a core zod schema used to validate tool input. */
interface InputSchema {
  safeParse(input: unknown): { success: true } | { success: false; error: { issues: unknown[] } };
}

/** A tool call's response, as wallet and core handlers return it. */
interface ToolResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** Core tools (by base name) this server does not support yet. */
const GASFREE_NOT_SUPPORTED =
  'GasFree is not supported yet: its API needs signed requests (and transfers a TIP-712 permit) that this server does not make yet.';

const SEEDING_NOT_SUPPORTED = 'Contract seeding is not supported: this server has no local chain to deploy test contracts to.';

/** Core tools (by base name) this server does not support yet: hidden from the list, and answered with the reason. */
const UNSUPPORTED_TOOLS: Record<string, string> = {
  chain_sign_multisig_tx: 'Multisig signing is not supported yet.',
  gasfree_get_account: GASFREE_NOT_SUPPORTED,
  gasfree_get_transactions: GASFREE_NOT_SUPPORTED,
  gasfree_send: GASFREE_NOT_SUPPORTED,
  seed_contract: SEEDING_NOT_SUPPORTED,
  seed_contracts: SEEDING_NOT_SUPPORTED,
  get_contract_address: SEEDING_NOT_SUPPORTED,
  list_contracts: SEEDING_NOT_SUPPORTED,
};

/** List inputs of batch tools (by base name), and how many items one call may carry (core's limit). */
const BATCH_FIELDS: Record<string, string> = { run_steps: 'steps' };
const MAX_BATCH_SIZE = LIMITS.MAX_BATCH_STEPS;

/** The result fields core keeps in a recorded step, and the txID of a transaction sent. */
const SUMMARY_FIELDS = ['clicked', 'typed', 'navigated', 'found', 'success', 'sessionId', 'address', 'tx_id'];

/** How many input problems an invalid call reports — enough to fix it, small enough to send back. */
const MAX_REPORTED_ISSUES = 10;

const SWAP_AMOUNT =
  'Input amount as a whole number in the source token\'s smallest unit: SUN for TRX ' +
  '(1 TRX = "1000000" — compare with balance_sun, not balance_trx), base units for tokens ' +
  '(1.5 of a 6-decimal token = "1500000")';
const SWAP_SLIPPAGE =
  'Slippage tolerance in percent (default: 0.5, or the server\'s maximum if lower). ' +
  'Values above the maximum (5 unless TL_SWAP_MAX_SLIPPAGE is set) are rejected';

const OWN_ADDRESS =
  'TRON address to query (base58 "T…"). Left out, the account selected in TronLink is used — ' +
  'this opens the TronLink approval page to connect if it is not connected yet';

/** Core parameter descriptions that are ambiguous or wrong for this server (by tool base name). */
const PARAM_DESCRIPTION_OVERRIDES: Record<string, Record<string, string>> = {
  chain_get_account: { address: OWN_ADDRESS },
  chain_get_tokens: { address: OWN_ADDRESS },
  chain_get_history: {
    address: OWN_ADDRESS,
    fingerprint: 'The fingerprint a previous call returned, to get the next page (of both lists)',
  },
  chain_get_staking: { address: OWN_ADDRESS },
  multisig_list_tx: {
    is_sign: 'Filter by signing status: true = signed, false = unsigned. Left out, both are returned',
  },
  chain_send: {
    amount:
      'Amount to send. TRX: in TRX with up to 6 decimals (e.g. "1.5"). TRC10 / TRC20: a whole number in the ' +
      'token\'s smallest unit (1 of an 18-decimal token = "1000000000000000000")',
    memo: 'Not supported yet: a transfer with a memo is refused. Leave it out',
  },
  navigate: {
    target: 'Target screen to navigate to. TronLink has no swap screen: "swap" is refused (swap with tl_chain_swap)',
  },
  list_flows: {
    id: 'Flow recipe ID to get full details (e.g. "switch_network", "transfer_trx"). Omit to list all flows.',
  },
  launch: {
    fixture: 'Not supported: a launch with a fixture is refused. Leave it out',
    fixtureData: 'Not supported. Leave it out',
    startChain: 'Not supported: there is no local chain to start. Leave it out',
  },
  chain_swap: { amount: SWAP_AMOUNT, slippage: SWAP_SLIPPAGE },
  chain_swap_v3: {
    amount: SWAP_AMOUNT,
    slippage: SWAP_SLIPPAGE,
    to_token: 'Target token address. "TRX" is not supported (the V3 router pays out WTRX) — use chain_swap to receive TRX',
    fee_tier:
      'Fee tier of the V3 pool, in hundredths of a basis point: 100 (0.01%), 500 (0.05%), 3000 (0.3%), 10000 (1%) (default: 3000)',
  },
};

/** tl_evaluate's own default timeout in core. */
const DEFAULT_EVALUATE_TIMEOUT_MS = 30000;
/** How long a page may take to answer before it counts as not responding. */
const UNRESPONSIVE_GRACE_MS = 3000;
/** How often a field or button that is not ready yet is looked at again. */
const READY_POLL_MS = 100;
/** How long Playwright gets for one look at an element, or one fill or click, which cannot be stopped. */
const ACTION_ATTEMPT_MS = 250;
const PAGE_UNRESPONSIVE =
  'The page is not responding: a script on it is still running. If this goes on, call tl_cleanup to close the browser, then tl_launch again.';
const LAUNCH_UNSUPPORTED =
  'fixture, fixtureData and startChain are not supported: this server has no fixture server and no local chain. ' +
  'Leave them out — the browser starts with a fresh profile, without a wallet.';

/** Core tool descriptions that still describe the old private-key signing (by base name). */
const TOOL_DESCRIPTION_OVERRIDES: Record<string, string> = {
  launch:
    'Launch a Chrome browser with the TronLink extension, in a fresh profile without a wallet (fixtures are not supported).',
  chain_get_address:
    'Get the TRON address (base58 + hex) of the account selected in the connected TronLink wallet. ' +
    'Opens the TronLink approval page to connect if needed.',
  chain_setup_multisig:
    'Configure multisig permissions on the account (accountPermissionUpdate, costs 100 TRX). Replaces the ' +
    'account\'s existing permissions: owner becomes this account alone, and the new active permission replaces all others. ' +
    'The active permission holds this account plus 1 to 4 co-signers, each with weight 1; threshold is how many of them ' +
    'must sign (1 to co-signers + 1) — e.g. one co-signer and threshold 2 is a 2-of-2.',
  clipboard: 'Read or write the browser clipboard (useful for copying addresses).',
  chain_get_history:
    'Query the transaction history of an address, newest first: TRX / TRC10 transfers and contract calls in ' +
    '"transactions", TRC20 token transfers (in and out) in "trc20_transfers" — a TRC721 item\'s transfer there ' +
    'has "token_id" instead of "value" (one whose token could not be checked keeps "value", with a "note": ask again). ' +
    'limit, only_to and only_from apply ' +
    'to both lists; pass the returned fingerprint to get the next page of both.',
  chain_get_staking:
    'Query staking status (Stake 2.0): frozen_bandwidth_sun / frozen_energy_sun are what is staked and not ' +
    'delegated — what can be unstaked or delegated; delegated_bandwidth_sun / delegated_energy_sun what is staked ' +
    'and delegated to other accounts; total_frozen_trx counts both. Also votes, pending unstaking, and the ' +
    'unstaked TRX that can be withdrawn now.',
  chain_resource:
    'Delegate, undelegate, or query resource delegations (bandwidth/energy; resource defaults to BANDWIDTH). ' +
    'All three act on the account selected in TronLink and connect to it if needed; delegate and undelegate need ' +
    'receiver and amount_trx and ask for a confirmation in TronLink.',
  chain_create_multisig_tx:
    'Create an unsigned multisig TRX transfer with a specific permission ID. The sender is always the account ' +
    'selected in TronLink. The transaction expires about 60 seconds after it is created.',
  multisig_list_tx:
    'Query multisig transaction list: pending/success/failed. Shows signature progress, threshold, current weight ' +
    'for each transaction. In the result, "total" counts the transactions on this page; "rangeTotal" is the number that match.',
  multisig_connect_ws:
    'Connect a WebSocket to the multisig service for an address. Its notifications cannot be read through a tool yet: ' +
    'poll multisig_list_tx to see pending transactions.',
  list_flows:
    'List available flow recipes (common multi-step workflows like switch_network, transfer_trx, chain_transfer_trx). ' +
    'Call with id to get full step details for a specific flow. Use the returned steps with tl_run_steps after ' +
    'substituting {{param}} placeholders.',
};

/**
 * A service base URL from the environment, without trailing slashes. It must
 * be https — plain http only to this machine or a private network (a node of
 * one's own): over the internet, anyone on the way could change what a node
 * answers (balances, the transactions it builds). A value that is neither
 * fails at startup; the error does not repeat it (a URL may carry an API key).
 */
function serviceUrl(variable: string): string | undefined {
  const value = process.env[variable]?.trim().replace(/\/+$/, '');
  if (!value) return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  const local = url !== undefined && (['localhost', '[::1]'].includes(url.hostname) ||
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d+\.\d+(\.\d+)?$/.test(url.hostname));
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || !/^https?:\/\/[^/]/i.test(value)) {
    throw new Error(`Invalid ${variable}: must be an https URL (http only for this machine or a private network address), e.g. https://nile.trongrid.io`);
  }
  return value;
}

/** A service URL as logged: its origin only, as an API key may be in its path or query. */
const loggedUrl = (value: string) => new URL(value).origin;

async function main() {
  const logger = (msg: string) => process.stderr.write(`[tronlink-mcp] ${msg}\n`);

  // Resolve extension path
  const extensionPath = resolveExtensionPath();
  logger(`Extension path: ${extensionPath || '(none found)'}`);

  const mode = process.env.TL_MODE?.trim() || 'prod';
  if (mode !== 'e2e' && mode !== 'prod') {
    throw new Error(`Invalid TL_MODE: "${process.env.TL_MODE}". Must be e2e or prod.`);
  }
  const headless = process.env.TL_HEADLESS === 'true';
  const slowMo = Number(process.env.TL_SLOW_MO?.trim() || '0');
  if (!Number.isInteger(slowMo) || slowMo < 0) {
    throw new Error(`Invalid TL_SLOW_MO: "${process.env.TL_SLOW_MO}". Must be a whole number of milliseconds.`);
  }

  // Set up capabilities
  const stateSnapshot = new TronLinkStateSnapshotCapability();

  // Wallet: signing goes through TronLink. Nothing is opened at startup —
  // the approval page appears the first time an address or signature is needed.
  // Paths are appended to these: a trailing slash would make "//wallet/…", which Nile answers with 405
  const chainGridUrl = serviceUrl('TL_TRONGRID_URL');
  const gasFreeBaseUrl = process.env.TL_GASFREE_BASE_URL;
  const msBaseURL = serviceUrl('TL_MULTISIG_BASE_URL');
  const tronNetwork = resolveTronNetwork(logger, chainGridUrl, [gasFreeBaseUrl, msBaseURL]);
  logger(`Network: ${tronNetwork}`);
  const wallet = new TronLinkWallet(tronNetwork, logger, undefined, resolveConfirmTimeoutMs());

  // Set up multisig capability if credentials provided
  const msSecretId = process.env.TL_MULTISIG_SECRET_ID;
  const msSecretKey = process.env.TL_MULTISIG_SECRET_KEY;
  const msChannel = process.env.TL_MULTISIG_CHANNEL;

  const multiSigCapability =
    msBaseURL && msSecretId && msSecretKey && msChannel
      ? new TronLinkMultiSigCapability({
          baseURL: msBaseURL,
          secretId: msSecretId,
          secretKey: msSecretKey,
          channel: msChannel,
        })
      : undefined;

  if (multiSigCapability) {
    logger(`MultiSig enabled: ${loggedUrl(msBaseURL!)}`);
    if (chainGridUrl) {
      logger(`TronGrid: ${loggedUrl(chainGridUrl)}`);
    }
  }

  // Set up on-chain capability if configured
  const onChainCapability =
    chainGridUrl
      ? new TronLinkOnChainCapability({
          wallet,
          tronGridUrl: chainGridUrl,
          tronGridApiKey: process.env.TL_TRONGRID_API_KEY,
          network: tronNetwork,
          sunswapRouter: process.env.TL_SUNSWAP_ROUTER,
          sunswapV3Router: process.env.TL_SUNSWAP_V3_ROUTER,
          wtrxAddress: process.env.TL_WTRX_ADDRESS,
          maxSlippagePercent: resolveMaxSlippage(),
        })
      : undefined;

  if (onChainCapability && chainGridUrl) {
    logger(`On-chain mode enabled: ${loggedUrl(chainGridUrl)}`);
  }

  // GasFree is not supported yet (see GASFREE_NOT_SUPPORTED); its URL still hints at the network
  if (gasFreeBaseUrl) {
    logger('TL_GASFREE_BASE_URL is set, but the GasFree tools are not supported yet — it is only used to detect the network');
  }

  const capabilities = {
    stateSnapshot,
    multiSig: multiSigCapability,
    onChain: onChainCapability,
  };

  // Create session manager
  const sessionManager = new TronLinkSessionManager({
    extensionPath,
    mode,
    headless,
    slowMo,
    capabilities,
  });

  // Register session manager
  setSessionManager(sessionManager);

  // Set up knowledge store
  const knowledgeStore = new RedactingKnowledgeStore(KNOWLEDGE_DIR);
  setKnowledgeStore(knowledgeStore);

  // Register flow recipes
  registerFlows();
  logger('Flow recipes registered');

  // Create MCP server
  const server = createMcpServer({
    name: 'TronLink MCP Server',
    version: SERVER_VERSION,
    logger,
    onCleanup: async () => {
      logger('Server shutting down...');
      multiSigCapability?.disconnectWebSocket();
      await wallet.stop();
    },
  });

  // Register wallet management tools
  const walletToolDefs = getWalletToolDefinitions(server.getToolPrefix(), wallet);
  const walletHandlers = new Map(walletToolDefs.map(d => [d.name, d.handler]));

  // Build core handler map (once)
  const coreHandlers = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
  for (const def of server.getToolDefinitions()) {
    if ('handler' in def && typeof def.handler === 'function') {
      coreHandlers.set(def.name, def.handler as (input: Record<string, unknown>) => Promise<unknown>);
    }
  }

  // Core's send and swap handlers pre-check the balance themselves: the swaps
  // read a TRX input as whole TRX while it is in SUN (every TRX swap looked
  // underfunded), and a TRC20 send lists every token the account holds first.
  // The capability checks the balance itself, with one request, so call it directly.
  const capabilityHandler =
    (run: (cap: TronLinkOnChainCapability, input: never) => Promise<unknown>, code: ErrorCode, failure: string) =>
    async (input: Record<string, unknown>) => {
      const startTime = Date.now();
      const sessionId = getSessionManager().getSessionId();
      if (!onChainCapability) {
        return createErrorResponse(ErrorCodes.TL_CAPABILITY_NOT_AVAILABLE, ON_CHAIN_NOT_CONFIGURED_MESSAGE, undefined, sessionId, startTime);
      }
      try {
        return createSuccessResponse(await run(onChainCapability, input as never), sessionId, startTime);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Not "Failed to …": the transaction may still go through
        const text = error instanceof OutcomeUnknownError ? message : `${failure}: ${message}`;
        return createErrorResponse(code, text, undefined, sessionId, startTime);
      }
    };
  // A few fields of the result, as core summarizes it: not the whole result,
  // which can hold what must not be written to disk (the clipboard's text)
  const summarizeResult = (result: unknown) => {
    if (!result || typeof result !== 'object') return String(result);
    const fields = Object.entries(result).filter(([key]) => SUMMARY_FIELDS.includes(key));
    return fields.map(([key, value]) => `${key}=${String(value)}`).join(', ') || 'ok';
  };
  // Core records each call of its own handlers in the knowledge store (during
  // a browser session); the handlers replacing them do the same
  const recordCall = async (name: string, input: Record<string, unknown>, response: ToolResponse, startTime: number) => {
    const sessionManager = getSessionManager();
    const sessionId = sessionManager.getSessionId();
    if (!sessionId) return;
    await knowledgeStore.recordStep({
      sessionId,
      context: sessionManager.getEnvironmentMode(),
      tool: { name, input },
      timing: { startedAt: new Date(startTime).toISOString(), completedAt: new Date().toISOString(), durationMs: Date.now() - startTime },
      outcome: {
        ok: response.ok,
        errorCode: response.error?.code,
        errorMessage: response.error?.message,
        resultSummary: response.ok ? summarizeResult(response.result) : undefined,
      },
      observation: {},
    }).catch(() => {}); // recording must not fail the call
  };
  const recorded =
    (name: string, handler: (input: Record<string, unknown>) => Promise<ToolResponse>) =>
    async (input: Record<string, unknown>) => {
      const startTime = Date.now();
      const response = await handler(input);
      await recordCall(name, input, response, startTime);
      return response;
    };
  const prefix = `${server.getToolPrefix()}_`;
  // The tables and handlers below name core's tools and parameters. After a
  // core upgrade that renames one, its entry would silently stop applying — a
  // hidden tool would be listed again, a replaced handler would be core's own
  const coreParams = new Map(
    (server.getToolDefinitions() as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>)
      .map((def) => [def.name, Object.keys(def.inputSchema.properties ?? {})]),
  );
  const assertCoreTool = (baseName: string, params: string[] = []) => {
    const known = coreParams.get(`${prefix}${baseName}`);
    const missing = known ? params.filter((param) => !known.includes(param)).map((param) => `${baseName}.${param}`) : [baseName];
    if (missing.length > 0) {
      throw new Error(`@tronlink/tronlink-mcp-core no longer has ${missing.join(', ')}: this server was written for another version of it.`);
    }
  };
  for (const baseName of [...Object.keys(UNSUPPORTED_TOOLS), ...Object.keys(TOOL_DESCRIPTION_OVERRIDES), ...Object.keys(BATCH_FIELDS)]) {
    assertCoreTool(baseName);
  }
  for (const [baseName, params] of Object.entries(PARAM_DESCRIPTION_OVERRIDES)) assertCoreTool(baseName, Object.keys(params));
  const override = (baseName: string, handler: (input: Record<string, unknown>) => Promise<ToolResponse>) => {
    assertCoreTool(baseName);
    coreHandlers.set(`${prefix}${baseName}`, recorded(`${prefix}${baseName}`, handler));
  };
  override('chain_send', capabilityHandler((cap, input) => cap.send(input), ErrorCodes.TL_CHAIN_SEND_FAILED, 'Failed to send'));
  override('chain_swap', capabilityHandler((cap, input) => cap.swap(input), ErrorCodes.TL_CHAIN_SWAP_FAILED, 'Failed to swap'));
  override('chain_swap_v3', capabilityHandler((cap, input) => cap.swapV3(input), ErrorCodes.TL_CHAIN_SWAP_FAILED, 'Failed to swap V3'));

  // Core's handler rebuilds the transaction from the fields it knows and drops
  // the rest (a memo in raw_data.data, …): the signatures collected for it
  // would no longer match what is submitted. Submit it as it was given.
  override('multisig_submit_tx', async (input) => {
    const startTime = Date.now();
    const sessionId = getSessionManager().getSessionId();
    if (!multiSigCapability) {
      return createErrorResponse(ErrorCodes.TL_CAPABILITY_NOT_AVAILABLE, 'MultiSig capability not available. Configure multisig credentials.', undefined, sessionId, startTime);
    }
    try {
      const result = await multiSigCapability.submitTransaction(input as never);
      return createSuccessResponse({ success: true, code: result.code, message: result.message, data: result.data }, sessionId, startTime);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return createErrorResponse(ErrorCodes.TL_MULTISIG_SUBMIT_FAILED, `Failed to submit multisig transaction: ${message}`, undefined, sessionId, startTime);
    }
  });

  // Core's own handlers, wrapped where they go wrong. Core records each call
  // of them; an answer the wrapper gives in its place is recorded here
  const wrap = (
    baseName: string,
    handler: (input: Record<string, unknown>, core: (input: Record<string, unknown>) => Promise<ToolResponse>) => Promise<ToolResponse>,
  ) => {
    assertCoreTool(baseName);
    const name = `${prefix}${baseName}`;
    const core = coreHandlers.get(name) as (input: Record<string, unknown>) => Promise<ToolResponse>;
    coreHandlers.set(name, async (input) => {
      const startTime = Date.now();
      let fromCore: ToolResponse | undefined;
      const response = await handler(input, async (coreInput) => (fromCore = await core(coreInput)));
      if (response !== fromCore) await recordCall(name, input, response, startTime);
      return response;
    });
  };
  const invalidInput = (message: string, details?: Record<string, unknown>): ToolResponse =>
    createErrorResponse(ErrorCodes.TL_INVALID_INPUT, message, details, getSessionManager().getSessionId());
  /** A page whose script did not come back; calls are refused until it answers again or the session is closed. */
  let unresponsivePage: Page | undefined;
  /** The promise's value, or undefined if it takes longer than `ms`. */
  const within = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
  };
  const sessionError = (code: ErrorCode, what: string, error: unknown): ToolResponse =>
    createErrorResponse(code, `${what}: ${error instanceof Error ? error.message : String(error)}`, undefined, sessionManager.getSessionId());

  // A snapshot's references are new ones (see withFreshRefs): one handed out
  // before keeps its element, whoever looks at the page meanwhile
  for (const baseName of ['accessibility_snapshot', 'describe_screen']) {
    wrap(baseName, async (input, core) => {
      const { value: response, renames } = await withFreshRefs(() => core(input));
      const rename = (node: unknown): void => {
        if (Array.isArray(node)) node.forEach(rename);
        else if (node && typeof node === 'object') {
          const item = node as Record<string, unknown>;
          if (typeof item.ref === 'string' && renames.has(item.ref)) item.ref = renames.get(item.ref);
          Object.values(item).forEach(rename);
        }
      };
      if (response.ok) rename(response.result);
      return response;
    });
  }

  // Waiting for the notification popup goes on while a batch of steps runs
  // (the batch may be what opens it), but the batch keeps its page: the popup
  // is then found, not switched to. Nor is it switched to once the client has
  // given up waiting, or when it has closed again already.
  wrap('wait_for_notification', async (input, core) => {
    if (!sessionManager.hasActiveSession()) return core(input);
    const sessionId = sessionManager.getSessionId();
    const timeout = typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : TIMEOUTS.NOTIFICATION;
    let popup: Page;
    try {
      popup = await sessionManager.findNotificationPage(timeout, isRequestCancelled);
    } catch (error) {
      return createErrorResponse(ErrorCodes.TL_WAIT_TIMEOUT, `Notification popup did not appear: ${error instanceof Error ? error.message : String(error)}`, undefined, sessionId);
    }
    const unchanged = 'the active page was not changed';
    if (isRequestCancelled()) return createErrorResponse(ErrorCodes.TL_WAIT_TIMEOUT, `Cancelled by the client: ${unchanged}.`, undefined, sessionId);
    if (popup.isClosed()) {
      return createErrorResponse(ErrorCodes.TL_WAIT_TIMEOUT, `The notification popup appeared, and closed again: ${unchanged}.`, undefined, sessionId);
    }
    if (pageTurns.busy && !inBatch.getStore()) {
      return createSuccessResponse({
        found: true, url: popup.url(), active: false,
        note: `A batch of steps is running on its own page: ${unchanged}. Once the batch has ended, switch to the popup with tl_switch_to_tab (role: "notification").`,
      }, sessionId);
    }
    sessionManager.setActivePage(popup);
    await popup.bringToFront().catch(() => {});
    return createSuccessResponse({ found: true, url: popup.url(), active: true }, sessionId);
  });

  // A wallet screen is a route of the wallet's page: from a dApp's tab, core
  // would only change that site's address and report the screen as opened
  wrap('navigate', async (input, core) => {
    // Core opens the home page for it, and reports the swap screen as opened
    if (input.target === 'swap') {
      return createErrorResponse(
        ErrorCodes.TL_NAVIGATION_FAILED,
        'TronLink has no swap screen: nothing was opened. Swap with tl_chain_swap or tl_chain_swap_v3.',
        undefined, sessionManager.getSessionId(),
      );
    }
    const walletScreen = !['url', 'notification', 'home', 'settings'].includes(String(input.target));
    if (walletScreen && sessionManager.hasActiveSession()) {
      try {
        await sessionManager.focusWalletPage();
      } catch (error) {
        return sessionError(ErrorCodes.TL_NAVIGATION_FAILED, 'Navigation failed', error);
      }
    }
    // Core opens "#/node_management", which TronLink does not have: it lands on the home page
    if (input.target === 'node_management' && sessionManager.hasActiveSession()) {
      const response = await core({ target: 'url', url: `${sessionManager.getExtensionBaseUrl()}#/settings/node_management` });
      if (response.ok) (response.result as { target: string }).target = 'node_management';
      return response;
    }
    return core(input);
  });

  // Core types and clicks with Playwright, which waits for the element to be
  // ready — a disabled field or button, say — and cannot be stopped, and which
  // finds the element again when it acts: a call the client cancelled
  // meanwhile would still type or click, and on whatever the page shows by
  // then (another form, after the tab moved on). So these calls are done here:
  // on the element found when the call starts, waiting for it to be ready in
  // short looks, between which the cancellation and the deadline are seen.
  // The fill or click itself then gets the time left: a page that takes a
  // while to handle it has been typed into or clicked all the same.
  /** Time left until `deadline`, for a Playwright timeout (where 0 would mean "no limit"). */
  const timeLeft = (deadline: number, most = ACTION_ATTEMPT_MS) => Math.max(1, Math.min(most, deadline - Date.now()));
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Whether `handle` is still the element on the page: not removed, not on a page that has moved on. */
  const attached = (handle: JSHandle) => handle.evaluate((node) => (node as Node).isConnected).catch(() => false);
  const GONE = 'the element was removed, or the page moved on to another screen, while the call waited: nothing was done';
  const notReady = (timeout: number) => `the element was not ready within ${timeout}ms (disabled, read-only or covered)`;

  /**
   * Where a click or type call starts: the page and its document. TronLink
   * changes screens within its document, by the part after "#"; loading
   * another page replaces the document. The call acts on neither the next
   * screen nor the next page — nor on the screen it started on, opened anew
   * after the page left it (the address is the same again, the form is not):
   * any navigation of the page counts. `end` stops watching and lets go of
   * the elements the call held.
   */
  const startOf = async () => {
    const page = sessionManager.getPage();
    const start = { page, navigated: false, document: undefined as JSHandle | undefined, held: [] as JSHandle[], end: async () => {} };
    const onNavigated = (frame: Frame) => { if (frame === page.mainFrame()) start.navigated = true; };
    page.on('framenavigated', onNavigated);
    start.document = await page.evaluateHandle(() => window.document).catch(() => undefined);
    if (start.document) start.held.push(start.document);
    start.end = async () => {
      page.off('framenavigated', onNavigated);
      await Promise.all(start.held.map((handle) => handle.dispose().catch(() => {})));
    };
    return start;
  };
  type Start = Awaited<ReturnType<typeof startOf>>;
  const movedOn = async (start: Start) =>
    start.navigated || start.document === undefined || !(await attached(start.document));

  /** The selector a click or type call names its element by (undefined: an accessibility ref not known). */
  const targetSelector = (input: Record<string, unknown>) => (input.a11yRef ? sessionManager.resolveA11yRef(String(input.a11yRef))
    : input.testId ? `[data-testid="${String(input.testId)}"]` : String(input.selector));
  /**
   * The element a click or type call names, once `ready` holds for it — or the
   * response that ends the call. It is looked for on the screen the call
   * starts on (`start`): one that shows up after the page has moved on to
   * another screen or page is not acted on. The selector is used whole: a CSS
   * list ("#a, #b") already matches whichever is there, and a comma can be
   * part of a text ('text=Save, then close'). An empty a11yRef or testId
   * counts as left out, as core's validation has it.
   */
  const whenReady = async (
    input: Record<string, unknown>, what: string, code: ErrorCode, timeout: number, deadline: number,
    ready: (handle: ElementHandle, timeout: number) => Promise<boolean>, start: Start,
  ): Promise<ElementHandle | ToolResponse> => {
    const fail = (message: string) => createErrorResponse(code, `${what} failed: ${message}`, undefined, sessionManager.getSessionId());
    const selector = targetSelector(input);
    if (!selector) return fail(sessionManager.a11yRefProblem(String(input.a11yRef)) ?? 'the accessibility ref has no element');
    let handle: ElementHandle | undefined;
    try {
      // The first match that is visible: with "#a, #b", a hidden #a does not hide #b
      const locator = start.page.locator(selector).filter({ visible: true }).first();
      await locator.waitFor({ state: 'visible', timeout: timeLeft(deadline, timeout) });
      handle = (await locator.elementHandle({ timeout: timeLeft(deadline) })) ?? undefined;
    } catch (error) {
      // An invalid selector fails at once: waiting longer would not help
      return fail(/Timeout/.test(String(error)) ? `the element did not appear within ${timeout}ms` : firstLine(error));
    }
    if (handle) start.held.push(handle);
    if (!handle || (await movedOn(start))) return fail(GONE);
    for (;;) {
      // Looked at after the check, which itself takes a moment: the client may cancel during it
      const isReady = await ready(handle, timeLeft(deadline));
      if (isRequestCancelled()) {
        return createErrorResponse(code, `${what} cancelled by the client: nothing was done.`, undefined, sessionManager.getSessionId());
      }
      // The same element may stay on the next screen (React keeps it): what the screen is counts too
      if ((!isReady && !(await attached(handle))) || (await movedOn(start))) return fail(GONE);
      if (Date.now() > deadline) return fail(notReady(timeout));
      if (isReady) return handle;
      await sleep(Math.min(READY_POLL_MS, timeLeft(deadline)));
    }
  };
  const callTimeout = (input: Record<string, unknown>) =>
    typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : TIMEOUTS.ELEMENT_WAIT;
  const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0];
  /** What a text field holds: an <input> or <textarea> its value, an editable region ([contenteditable]) its text. */
  const fieldText = (handle: ElementHandle) => handle.inputValue().catch(() => handle.evaluate((el) => {
    if (!(el as HTMLElement).isContentEditable) throw new Error('not a text field');
    return (el as HTMLElement).innerText;
  }));
  /** A whole number, or a decimal one, written with thousands separators (as TronLink writes an amount). */
  const THOUSANDS = /^\d{1,3}(,\d{3})+(\.\d*)?$/;
  /** How long a page gets to settle what was typed (a controlled field rewrites it) before it is read back. */
  const SETTLE_MS = 100;

  wrap('type', async (input, core) => {
    if (!sessionManager.hasActiveSession() || validateTargetSelection(input).valid !== true || typeof input.text !== 'string') {
      return core(input); // core reports what is wrong
    }
    const timeout = callTimeout(input);
    const deadline = Date.now() + timeout;
    const editable = (handle: ElementHandle) => handle.isEditable().catch(() => false);
    const start = await startOf();
    try {
      const handle = await whenReady(input, 'Type', ErrorCodes.TL_TYPE_FAILED, timeout, deadline, editable, start);
      if (!('fill' in handle)) return handle;
      let text = input.text;
      /** The text asked for, where the field's own thousands separators (in what it held) are not part of it. */
      let asked = input.text;
      // Not to be quoted in an error: what the field held, and so what it was to become
      let hidden = [input.text];
      const fail = (reason: string) => sessionError(ErrorCodes.TL_TYPE_FAILED, 'Type failed', new Error(reason));
      // What the call's selector finds before the text is typed (also inside
      // the page's components): to tell, afterwards, a field the page drew
      // anew from one that was there. What an earlier call noted on the field
      // (see below) no longer holds
      const there = input.a11yRef ? [] : await start.page.locator(targetSelector(input) ?? '').elementHandles().catch(() => []);
      start.held.push(...there);
      const origin = await start.page.evaluateHandle(([el, all]) => {
        delete (el as { __tlmcpTyped?: string }).__tlmcpTyped;
        return { before: new Set<unknown>(all as unknown[]) };
      }, [handle, there] as const).catch(() => undefined);
      if (origin) start.held.push(origin);
      // That look runs in the page, which may take its time: nothing is typed past the call's own
      if (Date.now() > deadline) return fail(`${notReady(timeout)}: nothing was typed`);
      try {
        if (input.clear === false) {
          const existing = await fieldText(handle);
          text = existing + input.text;
          hidden = [text, existing, input.text];
          // A number the field wrote with thousands separators (1,000) goes on as that number (1000, then 10001)
          asked = (THOUSANDS.test(existing.trim()) ? existing.trim().replace(/,/g, '') : existing) + input.text;
        }
        // One fill, which replaces what the field holds: a "clear, then fill"
        // stops halfway when the page locks the field once it is empty
        await handle.fill(text, { timeout: timeLeft(deadline, Infinity) });
      } catch (error) {
        const message = hidden.filter((value) => value.length >= 4).reduce((m, value) => m.split(value).join('[REDACTED]'), firstLine(error));
        if (!(await attached(handle)) || (await movedOn(start))) return fail(GONE);
        if (!/Timeout/.test(message)) return fail(message);
        // The page took the call's whole time to handle the text: it may hold it, or part of it
        if ((await fieldText(handle).catch(() => undefined)) !== text) {
          return fail(`the page did not finish taking the text within ${timeout}ms: the field may hold part of it, or the old text — look at it before typing again`);
        }
      }
      // A field may rewrite or refuse what is typed (TronLink drops the commas
      // from an amount: "1,5" becomes 15; it ignores more decimals than the
      // token has): what it holds is what would be sent. Spaces around it do
      // not count (TronLink trims an address), nor letter case in an EVM
      // address (written with its checksum capitals); elsewhere it does. In an
      // editable element, line breaks and runs of spaces do not count either
      // (its text comes back with the page's own)
      await sleep(SETTLE_MS);
      if (await movedOn(start)) {
        return fail('the page moved on right after the text was typed: the field shown may not hold it. Look at it before typing again');
      }
      // The field typed into is the one that counts, while the page still
      // shows it — whatever else the page shows that the selector would find.
      // Hidden, it is not shown to hold the text. Removed, the page may have
      // drawn it anew (with the text kept, or empty): the field is then the
      // one the caller's selector finds now that it did not find before the
      // text was typed — if there is one alone. A field that was there (of
      // another row), or several new ones (a whole list drawn anew), do not
      // tell which is the one typed into: the caller has to look.
      // (A reference stands for the element itself: gone, it finds none)
      let shown: ElementHandle | null = null;
      if (await attached(handle)) {
        if (await handle.isVisible().catch(() => false)) shown = handle;
      } else if (origin && !input.a11yRef) {
        const found = await start.page.locator(targetSelector(input) ?? '').filter({ visible: true }).elementHandles().catch(() => []);
        start.held.push(...found);
        const drawn: ElementHandle[] = [];
        for (const candidate of found) {
          if (await origin.evaluate(({ before }, el) => !before.has(el), candidate).catch(() => false)) drawn.push(candidate);
        }
        if (drawn.length > 1) {
          return fail('the page drew the form anew right after the text was typed, and the selector now finds several new fields: ' +
            'which of them was typed into cannot be told. Look at the page before going on');
        }
        shown = drawn[0] ?? null;
      }
      if (!shown) {
        return fail('the field is no longer shown: the page replaced or hid it right after the text was typed. Look at it before typing again');
      }
      const editableElement = await shown.evaluate((el) => (el as HTMLElement).isContentEditable).catch(() => false);
      const shape = (value: string) => {
        const trimmed = editableElement ? value.replace(/\s+/g, ' ').trim() : value.trim();
        return /^0x[0-9a-f]{40}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
      };
      // TronLink writes the whole part of an amount with thousands separators
      // as it is typed (1000 shows as 1,000): the same number. Not so a comma
      // that was typed ("1,5", which TronLink makes 15)
      const sameNumber = (held: string) => /^\d+(\.\d*)?$/.test(asked.trim()) && THOUSANDS.test(held.trim()) &&
        held.trim().replace(/,/g, '') === asked.trim();
      const held = await fieldText(shown).catch(() => undefined);
      const asTyped = held !== undefined && shape(held) === shape(text);
      if (held === undefined || (!asTyped && !sameNumber(held))) {
        return fail('the field does not hold the text typed: the page changed or refused it (a number with a comma, ' +
          'more decimals than allowed, too long, letters changed…). Look at the field before going on');
      }
      // On the transfer form's two fields, what was asked for is noted (a
      // property of the field): the transfer flows check the confirm page
      // against it — not against what the field holds later, which the page
      // may have changed. They take the note off as they read it; nothing is
      // noted on any other field (a password, a form of another page)
      await shown.evaluate((el, [typed, fields]) => {
        if (fields.some((field) => (el as Element).matches(field))) (el as { __tlmcpTyped?: string }).__tlmcpTyped = typed;
      }, [asked, [RECIPIENT_FIELD, AMOUNT_FIELD]] as [string, string[]]).catch(() => {});
      // Whether a number shown with separators is the number meant (an amount)
      // or a text changed (an id) is for the caller to tell: it is told how the field shows it
      if (!asTyped) {
        return createSuccessResponse({
          typed: true, target: getTargetLabel(input), textLength: text.length, fieldShows: held.trim(),
          note: 'The field shows the number with thousands separators: the same number, if it is an amount — not the same text, if it was to be kept as typed (an id).',
        }, sessionManager.getSessionId());
      }
      return createSuccessResponse({ typed: true, target: getTargetLabel(input), textLength: text.length }, sessionManager.getSessionId());
    } finally {
      await start.end();
    }
  });

  wrap('click', async (input, core) => {
    if (!sessionManager.hasActiveSession() || validateTargetSelection(input).valid !== true) return core(input);
    const timeout = callTimeout(input);
    const deadline = Date.now() + timeout;
    // A trial click runs Playwright's checks (enabled, not moving, not covered) without clicking
    const clickable = (handle: ElementHandle, ms: number) =>
      input.force === true ? attached(handle) : handle.click({ trial: true, timeout: ms }).then(() => true, () => false);
    const start = await startOf();
    try {
      const handle = await whenReady(input, 'Click', ErrorCodes.TL_CLICK_FAILED, timeout, deadline, clickable, start);
      if (!('click' in handle)) return handle;
      const pagesBefore = sessionManager.getTrackedPages().length;
      try {
        // Not waiting for what the click starts (a page loading): the click is done once it is made
        await handle.click({ timeout: timeLeft(deadline, Infinity), force: input.force === true, noWaitAfter: true });
        return createSuccessResponse(
          { clicked: true, target: getTargetLabel(input), pageClosedAfterClick: sessionManager.getTrackedPages().length < pagesBefore },
          sessionManager.getSessionId(),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Playwright had started pressing the button: the page may have taken the click
        const pressing = /performing click action/.test(message);
        const reason = pressing
          ? `the click was being made when the call's ${timeout}ms ran out, and the page had not finished handling it: it may have taken it — look at the screen before clicking again`
          : !(await attached(handle)) || (await movedOn(start)) ? GONE
            : /Timeout/.test(message) ? notReady(timeout) : firstLine(error);
        return sessionError(ErrorCodes.TL_CLICK_FAILED, 'Click failed', new Error(reason));
      }
    } finally {
      await start.end();
    }
  });

  // Reading: from a page of the server's own, so no page of the browser is
  // allowed to read the clipboard. Writing: TronLink's pages may (its
  // manifest), a web page only while the call runs.
  // One at a time: each takes the browser's clipboard permissions away when it
  // is done, and would take them from another one still running
  let clipboardTurn: Promise<unknown> = Promise.resolve();
  wrap('clipboard', async (input, core) => {
    if (!sessionManager.hasActiveSession()) return core(input);
    const run = async () => {
      try {
        if (input.operation === 'read') {
          return createSuccessResponse({ operation: 'read', text: await sessionManager.readClipboard(), success: true }, sessionManager.getSessionId());
        }
        return await sessionManager.withClipboardWrite(() => core(input));
      } catch (error) {
        return sessionError(ErrorCodes.TL_CLIPBOARD_FAILED, `Clipboard ${String(input.operation)} failed`, error);
      }
    };
    const turn = clipboardTurn.then(run);
    clipboardTurn = turn.catch(() => {});
    return turn;
  });

  // A script that never returns control (a busy loop) freezes its page: core's
  // own timeout fires, but core then reads the page to record the call and
  // waits on it for ever — as does every later call. Answer in its place.
  wrap('evaluate', async (input, core) => {
    if (!sessionManager.hasActiveSession()) return core(input);
    const page = sessionManager.getPage();
    const limit = (typeof input.timeout === 'number' ? input.timeout : DEFAULT_EVALUATE_TIMEOUT_MS) + UNRESPONSIVE_GRACE_MS;
    const response = await within(core(input), limit);
    if (response) return response;
    unresponsivePage = page;
    return createErrorResponse(ErrorCodes.TL_EVALUATE_FAILED, `Evaluate failed: the script was still running after ${limit}ms. ${PAGE_UNRESPONSIVE}`, undefined, sessionManager.getSessionId());
  });

  // The session's record is what tl_knowledge_sessions lists; core never writes it
  wrap('launch', async (input, core) => {
    // Core would start the browser and report the fixture as if it had been loaded
    if (input.fixture !== undefined || input.fixtureData !== undefined || input.startChain === true) {
      return invalidInput(LAUNCH_UNSUPPORTED);
    }
    const response = await core(input);
    const metadata = sessionManager.getSessionMetadata();
    if (response.ok && metadata) await knowledgeStore.writeSessionMetadata(metadata).catch(() => {});
    return response;
  });

  // Extend tool list with wallet tools, hide unsupported ones
  const toolDefs = server.getToolDefinitions() as unknown[];
  for (let i = toolDefs.length - 1; i >= 0; i--) {
    const def = toolDefs[i] as {
      name: string;
      description: string;
      inputSchema: { properties?: Record<string, { description?: string }> };
    };
    const baseName = def.name.startsWith(prefix) ? def.name.slice(prefix.length) : def.name;
    if (UNSUPPORTED_TOOLS[baseName]) {
      toolDefs.splice(i, 1);
      continue;
    }
    if (TOOL_DESCRIPTION_OVERRIDES[baseName]) def.description = TOOL_DESCRIPTION_OVERRIDES[baseName];
    for (const [param, description] of Object.entries(PARAM_DESCRIPTION_OVERRIDES[baseName] ?? {})) {
      const property = def.inputSchema.properties?.[param];
      if (property) property.description = description;
    }
  }
  for (const def of walletToolDefs) {
    toolDefs.push({ name: def.name, description: def.description, inputSchema: def.inputSchema });
  }

  // Override CallTool handler to route wallet tools + core tools
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const sdkServer = server.getServer();

  // Re-register ListTools to include wallet tools
  sdkServer.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (server.getToolDefinitions() as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>)
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }));

  /**
   * The calls that act on the page (or which page is used): a batch has the
   * page to itself, and one of these sent meanwhile is refused at once, as is
   * a batch sent while one of these runs (see PageTurns). Reading the page, and stopping the session (cleanup), go on;
   * so does waiting for the notification popup, which then does not switch to it.
   */
  const PAGE_ACTIONS = new Set(['launch', 'navigate', 'switch_to_tab', 'close_tab', 'click', 'type', 'scroll', 'keyboard', 'evaluate', 'clipboard', 'set_context']);
  /** The calls that tell what the page shows. */
  const PAGE_READS = new Set(['get_state', 'describe_screen', 'accessibility_snapshot', 'list_testids', 'screenshot']);
  /** All that uses the page: a batch with a step of these has the page to itself. */
  const USES_PAGE = new Set([...PAGE_ACTIONS, ...PAGE_READS, 'wait_for', 'wait_for_notification']);
  const pageTurns = new PageTurns();
  /** True while a batch that has the page runs its steps: they are its own, not calls sent meanwhile. */
  const inBatch = new AsyncLocalStorage<boolean>();
  const batchRunning = (): ToolResponse => createErrorResponse(
    ErrorCodes.TL_INTERNAL_ERROR,
    'A batch of steps (tl_run_steps) is running on the page: this call was not run, and nothing was done. Send it again once the batch has ended',
    undefined, getSessionManager().getSessionId(),
  );
  const pageInUse = () => createErrorResponse(
    ErrorCodes.TL_INTERNAL_ERROR,
    'The page is in use by another call (a batch of steps, or a call acting on the page): this batch was not run, and nothing was done. ' +
    'Look at the page, and send it again once that call has ended',
    undefined, getSessionManager().getSessionId(),
  );

  /**
   * Run one tool call: wallet tools first, then core tools with their input
   * validated. A call works on one page throughout — the one active as it
   * starts, or the one it switches to itself.
   */
  const dispatch = (requestedName: string, input: Record<string, unknown>): Promise<ToolResponse> =>
    sessionManager.withCallPage(() => dispatchOnPage(requestedName, input));
  const dispatchOnPage = async (requestedName: string, input: Record<string, unknown>): Promise<ToolResponse> => {
    // Core's routing also accepted tool names without the prefix
    const name = requestedName.startsWith(prefix) ? requestedName : `${prefix}${requestedName}`;
    const walletHandler = walletHandlers.get(name);
    if (walletHandler) return walletHandler(input);

    const coreHandler = coreHandlers.get(name);
    if (!coreHandler) return invalidInput(`Unknown tool: ${requestedName}`);

    const baseName = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (UNSUPPORTED_TOOLS[baseName]) {
      return createErrorResponse(ErrorCodes.TL_CAPABILITY_NOT_AVAILABLE, UNSUPPORTED_TOOLS[baseName], undefined, getSessionManager().getSessionId());
    }
    // Bound batch inputs before validating them: every item is validated, run and recorded
    const batchField = BATCH_FIELDS[baseName];
    const batch = batchField ? input[batchField] : undefined;
    if (Array.isArray(batch) && batch.length > MAX_BATCH_SIZE) {
      return invalidInput(`Invalid input: ${batchField} lists ${batch.length} items; at most ${MAX_BATCH_SIZE} are allowed per call`);
    }

    // Replacing core's CallTool handler also skips its input validation — run it here
    // — strictly: a misspelt field ("addr") must not pass as "no address given"
    const declared = (schemas as Record<string, (InputSchema & { strict?: () => InputSchema }) | undefined>)[baseName];
    const schema = declared?.strict ? declared.strict() : declared;
    const parsed = schema?.safeParse(input);
    if (parsed && !parsed.success) {
      const issues = parsed.error.issues.slice(0, MAX_REPORTED_ISSUES);
      const omitted = parsed.error.issues.length - issues.length;
      return invalidInput(
        `Invalid input: ${JSON.stringify(issues)}${omitted > 0 ? ` (and ${omitted} more problems)` : ''}`,
        { issues },
      );
    }

    // While a session is open, core reads the page after every call, also for tools that do not use the browser
    if (unresponsivePage && baseName !== 'cleanup') {
      const frozen = !unresponsivePage.isClosed() && (await within(unresponsivePage.evaluate('1').catch(() => 1), UNRESPONSIVE_GRACE_MS)) === undefined;
      if (frozen) return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR, PAGE_UNRESPONSIVE, undefined, getSessionManager().getSessionId());
      unresponsivePage = undefined;
    }

    // A reference is of one window: not used in another (its selector finds
    // the element it was given for, not a copy of it: see the session manager)
    if (typeof input.a11yRef === 'string' && input.a11yRef && sessionManager.hasActiveSession()) {
      const problem = sessionManager.a11yRefProblem(input.a11yRef);
      if (problem) return createErrorResponse(ErrorCodes.TL_TARGET_NOT_FOUND, problem.replace(/^./, (c) => c.toUpperCase()), undefined, sessionManager.getSessionId());
    }

    // A call that tells what the page shows reads it several times (its
    // address, its test ids, its tree): the page moving on meanwhile, to
    // another screen or address, is watched for
    let movedOnWhileRead = false;
    let watched: Page | undefined;
    const onNavigated = (frame: Frame) => { if (frame === watched?.mainFrame()) movedOnWhileRead = true; };
    if (PAGE_READS.has(baseName) && sessionManager.hasActiveSession()) {
      try {
        watched = sessionManager.getPage();
        watched.on('framenavigated', onNavigated);
      } catch {
        watched = undefined; // no page left: the call says so itself
      }
    }
    let response: ToolResponse;
    try {
      const call = (callInput: Record<string, unknown>) => withToolInput(callInput, () => coreHandler(callInput));
      response = (await (PAGE_ACTIONS.has(baseName) && !inBatch.getStore()
        ? pageTurns.single(() => call(input), batchRunning)
        : call(input))) as ToolResponse;
    } catch (error) {
      // Core's own CallTool turned a thrown error into an error response; keep doing so
      const message = error instanceof Error ? error.message : String(error);
      return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR, message, undefined, getSessionManager().getSessionId());
    } finally {
      watched?.off('framenavigated', onNavigated);
    }
    // What a call read of a page that closed meanwhile (a popup closing itself) is
    // partly of the page it went on in: not told as one page's
    // (a page that is closing fails to answer a moment before it counts as
    // closed, and counts as closed a moment after it has stopped showing anything)
    const read = response.ok && PAGE_READS.has(baseName) ? sessionManager.firstPageOfCall() : undefined;
    const answers = read && (await within(read.evaluate('1').then(() => true, () => false), UNRESPONSIVE_GRACE_MS));
    if (read && (answers === false || read.isClosed())) {
      return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR,
        'The page closed while it was being read (a popup that closed itself?): what was read is not told. Read again, to see the page that is active now',
        undefined, sessionManager.getSessionId());
    }
    if (read && movedOnWhileRead) {
      return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR,
        'The page moved on to another screen or address while it was being read: what was read is partly of each, and is not told. Read again',
        undefined, sessionManager.getSessionId());
    }
    if (!response.ok && response.error?.message.includes('TL_CHAIN_PRIVATE_KEY')) {
      response.error.message = ON_CHAIN_NOT_CONFIGURED_MESSAGE;
    }
    // Core's stake / resource / multisig handlers report an unknown outcome as "Failed to …"
    if (!response.ok && response.error) response.error.message = withoutFailurePrefix(response.error.message);
    return response;
  };

  // Core runs batch steps through its own handler table, which bypasses the
  // routing above (validation, the send and swap handlers, wallet tools), so
  // the steps are run here instead — with the same result shape as core's.
  // A batch with a failed step is no success, as core reported it: a caller
  // reading only that would take an unfinished flow (a transfer) for done
  const batchFailed = (
    summary: { completed: number; total: number; results: Array<{ step: number; tool: string; ok: boolean; error?: string }>; stoppedAtStep?: number },
    startTime: number,
  ) => {
    const failed = summary.results.filter((step) => !step.ok);
    const first = summary.stoppedAtStep ? summary.results[summary.stoppedAtStep - 1] : failed[0];
    const message = summary.stoppedAtStep
      ? `Step ${first.step} of ${summary.total} (${first.tool}) failed, so the batch stopped there: ${first.error ?? 'no reason given'}`
      : `${failed.length} of ${summary.total} steps failed; the first was step ${first.step} (${first.tool}): ${first.error ?? 'no reason given'}`;
    return createErrorResponse(ErrorCodes.TL_BATCH_STEP_FAILED, message, summary, getSessionManager().getSessionId(), startTime);
  };
  // One batch at a time on the page: two flows run at once would fill the same
  // form. The second is refused, not kept waiting: it was sent for the page
  // as it was, which the first is changing
  // — a batch that uses the page, be it to read it or wait for it only (what
  // its steps tell is of one page, which no other call switches meanwhile):
  // one of lookups only (balances, staking) needs no page, and runs alongside anything
  coreHandlers.set(`${prefix}run_steps`, (input) => {
    const { steps, stopOnError = true } = input as {
      steps: Array<{ tool: string; input: Record<string, unknown> }>;
      stopOnError?: boolean;
    };
    const actsOnPage = steps.some(({ tool }) => USES_PAGE.has(tool.startsWith(prefix) ? tool.slice(prefix.length) : tool));
    const run = () => inBatch.run(actsOnPage, async () => {
      const startTime = Date.now();
      const results: Array<{ step: number; tool: string; ok: boolean; result?: unknown; error?: string }> = [];
      for (let i = 0; i < steps.length; i++) {
        const { tool, input: stepInput } = steps[i];
        const name = tool.startsWith(prefix) ? tool : `${prefix}${tool}`;
        // Once the client has cancelled, the remaining steps are not run, whatever stopOnError says
        const cancelled = isRequestCancelled();
        const response = cancelled
          ? createErrorResponse(ErrorCodes.TL_BATCH_STEP_FAILED, 'Cancelled by the client', undefined, getSessionManager().getSessionId())
          : name === `${prefix}run_steps`
            ? invalidInput('run_steps cannot be nested')
            : await dispatch(name, stepInput ?? {});
        results.push({
          step: i + 1,
          tool,
          ok: response.ok,
          result: response.ok ? response.result : undefined,
          error: response.ok ? undefined : response.error?.message,
        });
        if (!response.ok && (stopOnError || cancelled)) {
          return batchFailed({ completed: i, total: steps.length, results, stoppedAtStep: i + 1 }, startTime);
        }
      }
      const summary = { completed: steps.length, total: steps.length, results };
      return results.every((step) => step.ok)
        ? createSuccessResponse(summary, getSessionManager().getSessionId(), startTime)
        : batchFailed(summary, startTime);
    });
    return actsOnPage ? pageTurns.batch(run, pageInUse) : run();
  });

  sdkServer.setRequestHandler(CallToolRequestSchema, (request, extra) => runWithRequestSignal(extra.signal, async () => {
    const { name, arguments: args } = request.params;
    const response = await dispatch(name, (args || {}) as Record<string, unknown>);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(response) }],
      isError: !response.ok,
    };
  }));

  logger(`Wallet tools registered: ${walletToolDefs.map(d => d.name).join(', ')}`);

  // Start serving
  await server.start();
  logger('Server ready. Waiting for MCP client connections...');

  // The core server shuts down only on SIGINT/SIGTERM. A client that goes away
  // by closing stdin (e.g. after a crash) would otherwise leave this process
  // running: the approval server and a multisig WebSocket keep it alive.
  let exiting = false;
  process.stdin.once('end', () => {
    if (exiting) return;
    exiting = true;
    logger('Client disconnected (stdin closed)');
    void server.stop().finally(() => process.exit(0));
  });
}

function resolveExtensionPath(): string {
  // Check environment variable first
  if (process.env.TRONLINK_EXTENSION_PATH) {
    const p = path.resolve(process.env.TRONLINK_EXTENSION_PATH);
    if (fs.existsSync(p)) return p;
    // Not replaced by a build found elsewhere: that would load a different extension than the one asked for
    process.stderr.write(
      `[tronlink-mcp] WARNING: TRONLINK_EXTENSION_PATH="${p}" does not exist; tl_launch will fail until it is fixed\n`,
    );
    return p;
  }

  // Check common locations
  const candidates = [
    // TronLink extension pro default locations (sibling)
    path.resolve('../tronlink-extension-pro/dist'),
    path.resolve('../tronlink-extension-pro/dist/prd'),
    // From tronlinkai workspace (up two levels from src)
    path.resolve(__dirname, '../../tronlink-extension-pro/dist'),
    path.resolve(__dirname, '../../tronlink-extension-pro/dist/prd'),
    // Parent workspace (e.g. tronlinkai/mcp-server-tronlink -> tronlink/tronlink-extension-pro)
    path.resolve('../../tronlink-extension-pro/dist'),
    path.resolve('../../tronlink-extension-pro/dist/prd'),
    // Three levels up from __dirname (dist/index.js -> mcp-server-tronlink -> tronlinkai -> tronlink)
    path.resolve(__dirname, '../../../tronlink-extension-pro/dist'),
    path.resolve(__dirname, '../../../tronlink-extension-pro/dist/prd'),
  ];

  for (const candidate of candidates) {
    const manifestPath = path.join(candidate, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      return candidate;
    }
  }

  // Default fallback
  process.stderr.write(
    '[tronlink-mcp] WARNING: No extension build found. Set TRONLINK_EXTENSION_PATH.\n',
  );
  // No path: tl_launch then says that no extension build was found
  return '';
}

main().catch((error) => {
  process.stderr.write(
    `[tronlink-mcp] Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
