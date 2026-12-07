#!/usr/bin/env node

import * as path from 'node:path';
import * as fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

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
import { RedactingKnowledgeStore, recordedApart, withFinalOutcome, withToolInput } from './knowledge-store.js';
import { TronLinkWallet, runWithRequestSignal, isRequestCancelled, onRequestCancelled, DEFAULT_CONFIRM_TIMEOUT_MS } from './wallet.js';
import { getWalletToolDefinitions } from './wallet-tools.js';
import { PageTurns } from './page-turns.js';
import { TronLinkSessionManager, withFreshRefs } from './session-manager.js';
import type { ElementHandle, Frame, JSHandle, Page } from 'playwright';
import { TronLinkStateSnapshotCapability } from './capabilities/state-snapshot.js';
import { TronLinkMultiSigCapability } from './capabilities/multisig.js';
import { assertTronAddress } from './capabilities/tron-crypto.js';
import { OutcomeUnknownError, TronLinkOnChainCapability, withoutFailurePrefix } from './capabilities/on-chain.js';
import { registerFlows } from './flows/index.js';
import { AMOUNT_FIELD, CALL_NAME, RECIPIENT_FIELD } from './flows/transfer-trx.js';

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
/** The longest wait a tool takes (an hour): a timer holds no more than 2^31 − 1 ms, and ends at once beyond. */
const MAX_TIMEOUT_MS = 3_600_000;

function resolveTronNetwork(
  logger: (msg: string) => void,
  tronGridUrl: string | undefined,
  otherUrls: Array<string | undefined>,
): string {
  const fromKeyword = (url: string): string | undefined => {
    // (its host and path, by whole names: not a key that happens to hold "nile", nor "juvenile")
    const lower = url.toLowerCase().split(/[?#]/)[0];
    const named = (network: string) => new RegExp(`(^|[/.\\-_])${network}([/.\\-_:]|$)`).test(lower);
    if (named('nile')) return 'tron:nile';
    if (named('shasta')) return 'tron:shasta';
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

const SWAP_ACTION =
  '"estimate" quotes the swap; "execute" makes it. Selling a token (not TRX) may ask for a token approval first — a ' +
  'confirmation and a fee of its own. It is on-chain before the swap is checked a last time and signed: if the swap ' +
  'then cannot be made (the price moved, a price limit cannot be met, you reject it), the approval and its fee remain';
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
  chain_swap: { action: SWAP_ACTION, amount: SWAP_AMOUNT, slippage: SWAP_SLIPPAGE },
  chain_swap_v3: {
    action: SWAP_ACTION,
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
    'selected in TronLink, and the permission must be one of its active permissions that may sign a transfer of TRX. ' +
    'The transaction can be signed and broadcast for 23 hours: the result gives the time it expires (expires_at).',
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
    /^(127\.\d+|10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(url.hostname));
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || !/^https?:\/\/[^/]/i.test(value)) {
    throw new Error(`Invalid ${variable}: must be an https URL (http only for this machine or a private network address), e.g. https://nile.trongrid.io`);
  }
  // Paths are added to it as they are: a query or fragment would swallow them
  // (every request then goes to the wrong address), and a user name or
  // password in it is refused by fetch, in an error that quotes them
  // ("…/rpc?" and "…/rpc#" too: an empty query or fragment is still one)
  if (url.username || url.password || /[?#]/.test(value)) {
    throw new Error(`Invalid ${variable}: must be a base URL without user name, password, query (?…) or fragment (#…). A key the service wants in the address goes in its path; TronGrid's goes in TL_TRONGRID_API_KEY`);
  }
  return value;
}

/** An API key from the environment: sent as a header, so it must be one line of visible characters. The error does not repeat it. */
function apiKey(variable: string): string | undefined {
  const value = process.env[variable]?.trim();
  if (!value) return undefined;
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new Error(`Invalid ${variable}: must be one line of letters, digits and symbols, without spaces or line breaks`);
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
  // ("TRUE", or "1", taken for false would open a window where none was asked for)
  const headlessSetting = process.env.TL_HEADLESS?.trim().toLowerCase() || 'false';
  if (headlessSetting !== 'true' && headlessSetting !== 'false') {
    throw new Error(`Invalid TL_HEADLESS: "${process.env.TL_HEADLESS}". Must be true or false.`);
  }
  const headless = headlessSetting === 'true';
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
  const chainApiKey = apiKey('TL_TRONGRID_API_KEY');
  const gasFreeBaseUrl = process.env.TL_GASFREE_BASE_URL;
  const msBaseURL = serviceUrl('TL_MULTISIG_BASE_URL');
  const tronNetwork = resolveTronNetwork(logger, chainGridUrl, [gasFreeBaseUrl, msBaseURL]);
  logger(`Network: ${tronNetwork}`);
  const wallet = new TronLinkWallet(tronNetwork, logger, undefined, resolveConfirmTimeoutMs());

  // Set up multisig capability if credentials provided
  // (one left blank is one not set: the tools would be on, and every request refused by the service)
  const msSecretId = process.env.TL_MULTISIG_SECRET_ID?.trim() || undefined;
  const msSecretKey = process.env.TL_MULTISIG_SECRET_KEY?.trim() || undefined;
  const msChannel = process.env.TL_MULTISIG_CHANNEL?.trim() || undefined;

  const multiSigCapability =
    msBaseURL && msSecretId && msSecretKey && msChannel
      ? new TronLinkMultiSigCapability({
          baseURL: msBaseURL,
          secretId: msSecretId,
          secretKey: msSecretKey,
          channel: msChannel,
        })
      : undefined;

  const multisigSettings = { TL_MULTISIG_BASE_URL: msBaseURL, TL_MULTISIG_SECRET_ID: msSecretId, TL_MULTISIG_SECRET_KEY: msSecretKey, TL_MULTISIG_CHANNEL: msChannel };
  const multisigMissing = Object.entries(multisigSettings).filter(([, value]) => !value).map(([variable]) => variable);
  if (!multiSigCapability && multisigMissing.length < 4) {
    logger(`WARNING: the multisig tools are off: ${multisigMissing.join(', ')} ${multisigMissing.length > 1 ? 'are' : 'is'} not set (all four are needed)`);
  }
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
          tronGridApiKey: chainApiKey,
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
  // Core's handlers of these four read the account, its stake or its
  // delegations first, by calls of their own: outside the queue (on a
  // balance an earlier transaction is still changing), and of the account
  // selected then — which need not be the one the transaction is then built
  // for. The capability checks what it must itself, and the node the rest
  override('chain_stake', capabilityHandler((cap, input) => cap.stake(input), ErrorCodes.TL_CHAIN_SEND_FAILED, 'Failed to stake'));
  override('chain_resource', capabilityHandler((cap, input) => cap.resource(input), ErrorCodes.TL_CHAIN_QUERY_FAILED, 'Failed to manage resource'));
  override('chain_setup_multisig', capabilityHandler((cap, input) => cap.setupMultisig(input), ErrorCodes.TL_CHAIN_SEND_FAILED, 'Failed to setup multisig'));
  override('chain_create_multisig_tx', capabilityHandler((cap, input) => cap.createMultisigTx(input), ErrorCodes.TL_CHAIN_SEND_FAILED, 'Failed to create multisig tx'));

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

  /** How long TronLink gets to draw a screen it was asked for (it sends the page on as it draws). */
  const SCREEN_DRAWN_MS = 3000;
  /** How long a screen, once drawn, is watched for TronLink sending the page on. */
  const SCREEN_SETTLED_MS = 1000;
  /** The screen of a wallet address: the part after "#", without its query. */
  const screenOf = (url: string) => (url.split('#')[1] ?? '').split('?')[0];
  /** The screen each target of tl_navigate opens (core's addresses; node_management: see below). */
  const WALLET_SCREENS: Record<string, string> = {
    home: '/home', settings: '/settings', send: '/transfer/step1', receive: '/receive', assets: '/assets_management/my_assets',
    address_book: '/address_book/list', node_management: '/settings/node_management', dapp_list: '/dapp_list',
  };
  /** The screens TronLink sends any other on to, while it cannot show them. */
  const NOT_READY: Record<string, string> = {
    '/guide': 'no wallet has been created or imported in this browser yet',
    '/login': 'the wallet is locked',
  };
  /**
   * `opened`, as it turned out once TronLink had drawn the page. TronLink
   * shows nothing until it knows whether there is a wallet and whether it is
   * unlocked, then draws — and sends the page on as it does: to its guide
   * (no wallet yet), its login (locked), the screen it showed last (which it
   * reopens when its page is loaded), or its home (a screen it does not
   * have). The screen asked for is open only if the page is drawn and still
   * at it a moment later, whatever address was set: anything else fails,
   * telling where the page is. (A page sent on later than that is not seen
   * here: the next read tells.)
   */
  const stayed = async (opened: ToolResponse, target: string): Promise<ToolResponse> => {
    if (!opened.ok || !sessionManager.hasActiveSession()) return opened;
    let page: Page;
    try {
      page = sessionManager.getPage();
    } catch {
      return opened;
    }
    if (!sessionManager.isWalletOwnPage(page)) return opened;
    const notOpen = (reason: string, sentOn = false) => createErrorResponse(ErrorCodes.TL_NAVIGATION_FAILED,
      `The ${target} screen is not open: ${reason}`, { currentUrl: page.isClosed() ? undefined : page.url(), sentOn }, sessionManager.getSessionId());
    const until = Date.now() + SCREEN_DRAWN_MS;
    let drawn = false;
    while (!drawn && Date.now() < until && !page.isClosed()) {
      drawn = (await within(page.evaluate(() => (document.querySelector('#root')?.childElementCount ?? 0) > 0).catch(() => false), UNRESPONSIVE_GRACE_MS)) === true;
      if (!drawn) await sleep(50);
    }
    if (page.isClosed()) return notOpen('the page closed');
    if (!drawn) {
      return notOpen(`TronLink had drawn nothing ${SCREEN_DRAWN_MS}ms after the address was set (the page is blank). Look at it (tl_describe_screen) before going on`);
    }
    await sleep(SCREEN_SETTLED_MS);
    if (page.isClosed()) return notOpen('the page closed');
    // (Not compared with the address core read after opening it: TronLink may
    // have sent the page on before that already)
    const now = screenOf(page.url());
    if (NOT_READY[now]) {
      return notOpen(`TronLink went on to "#${now}" — ${NOT_READY[now]}. Nothing can be done on the ${target} screen until then`);
    }
    const asked = WALLET_SCREENS[target];
    // (home is also what "#/" shows)
    if (asked && now !== asked && !(target === 'home' && (now === '' || now === '/'))) {
      return notOpen(`TronLink went on to "#${now}" (it reopens the screen it showed last when its page is loaded, and shows its home for a screen it does not have). ` +
        'Look at the page (tl_describe_screen) before going on', true);
    }
    (opened.result as { currentUrl?: string }).currentUrl = page.url();
    return opened;
  };

  /**
   * Open a wallet screen — once more if TronLink sent the page on to another
   * of its screens: it does that as its page is loaded (to the screen it
   * showed last); on the page then loaded, the address alone changes.
   */
  const twice = async (open: () => Promise<ToolResponse>): Promise<ToolResponse> => {
    const first = await open();
    // (not once the client has cancelled: nothing more is opened for it)
    return !first.ok && !isRequestCancelled() && (first.error as { details?: { sentOn?: boolean } } | undefined)?.details?.sentOn ? open() : first;
  };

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
    // Core opens "#/node_management", which TronLink does not have (it lands on
    // the home page), and "#/address_book", which shows nothing (the list is a screen under it)
    const target = String(input.target);
    if (['node_management', 'address_book'].includes(target) && sessionManager.hasActiveSession()) {
      return twice(async () => {
        const response = await core({ target: 'url', url: `${sessionManager.getExtensionBaseUrl()}#${WALLET_SCREENS[target]}` });
        if (response.ok) (response.result as { target: string }).target = target;
        return stayed(response, target);
      });
    }
    if (['url', 'notification'].includes(String(input.target))) return core(input);
    return twice(async () => stayed(await core(input), String(input.target)));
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
   * any navigation of the page counts, also one that changes the query of
   * its address alone ("?order=A" to "?order=B" is another record under the
   * same button, the same field), and whenever it comes: before the text is
   * typed, as the field takes the focus, or right after.
   * `end` stops watching and lets go of the elements the call held.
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
      // Waited for in short turns: a client that cancels, or a page that
      // moves on, ends the wait — not the call's whole time later
      for (;;) {
        const appeared = await locator.waitFor({ state: 'visible', timeout: timeLeft(deadline) }).then(() => true, (error) => {
          if (/Timeout/.test(String(error))) return false;
          throw error;
        });
        if (appeared) break;
        if (isRequestCancelled()) {
          return createErrorResponse(code, `${what} cancelled by the client: nothing was done.`, undefined, sessionManager.getSessionId());
        }
        if (await movedOn(start)) return fail(GONE);
        if (Date.now() >= deadline) return fail(`the element did not appear within ${timeout}ms`);
      }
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
  /** A number without separators, as it counts: no zeros in front, none at the end of its decimals. Undefined for anything else. */
  const plainNumber = (value: string): string | undefined => {
    let number = value.trim();
    if (!/^(\d+(\.\d*)?|\.\d+)$/.test(number)) return undefined;
    number = number.replace(/^0+(?=\d)/, '');
    if (number.startsWith('.')) number = `0${number}`;
    return number.includes('.') ? number.replace(/0+$/, '').replace(/\.$/, '') : number;
  };
  /** The page navigated as the field took the text (its focus, its input), or right after: the text may be in another record's field. */
  const TYPED_THEN_MOVED = 'the page navigated (to another screen, address or query) as the text was typed, or right after: the text may have gone into the field of what it shows now, ' +
    'or the field shown may not hold it. Look at the page before going on';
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
      // What an earlier call noted on the field (see below) no longer holds,
      // whether or not this one gets to type: taken off first, also from a
      // field this call then finds disabled, or loses to a navigation
      const named = targetSelector(input);
      if (named && sessionManager.isWalletOwnPage(start.page)) {
        await within(start.page.locator(named).evaluateAll((elements) => {
          for (const element of elements) delete (element as { __tlmcpTyped?: string }).__tlmcpTyped;
        }).catch(() => {}), timeLeft(deadline, UNRESPONSIVE_GRACE_MS));
      }
      const handle = await whenReady(input, 'Type', ErrorCodes.TL_TYPE_FAILED, timeout, deadline, editable, start);
      if (!('fill' in handle)) return handle;
      // The wallet's amount field drops commas and writes its own: "1,250"
      // shows as typed, and is 1250 — or was 1.25 meant? Refused before it is typed
      if (input.text.includes(',') && sessionManager.isWalletOwnPage(start.page) &&
        (await handle.evaluate((el, field) => (el as Element).matches(field), AMOUNT_FIELD).catch(() => false))) {
        return sessionError(ErrorCodes.TL_TYPE_FAILED, 'Type failed', new Error(
          'TronLink drops the commas of an amount ("1,5" becomes 15, and "1,250" 1250): write it with digits and a decimal point only. Nothing was typed'));
      }
      let text = input.text;
      /** The text asked for, where the field's own thousands separators (in what it held) are not part of it. */
      let asked = input.text;
      // Not to be quoted in an error: what the field held, and so what it was to become
      let hidden = [input.text];
      const fail = (reason: string) => sessionError(ErrorCodes.TL_TYPE_FAILED, 'Type failed', new Error(reason));
      // Nothing is typed past the call's own time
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
        if (await movedOn(start)) return fail(GONE);
        // The field takes the focus first, and the page a moment to answer
        // it: a page that shows another record once its field is focused,
        // and saves what is typed as it is typed, would have saved the text
        // to that record by the time the navigation is seen
        await handle.focus();
        await sleep(SETTLE_MS);
        if (isRequestCancelled()) return fail('cancelled by the client: nothing was typed');
        if (await movedOn(start)) {
          return fail('the page navigated (to another screen, address or query) as the field took the focus: what it shows now is not what the text was for. Nothing was typed');
        }
        await handle.fill(text, { timeout: timeLeft(deadline, Infinity) });
      } catch (error) {
        const message = hidden.filter((value) => value.length >= 4).reduce((m, value) => m.split(value).join('[REDACTED]'), firstLine(error));
        if (!(await attached(handle))) return fail(GONE);
        if (await movedOn(start)) return fail(TYPED_THEN_MOVED);
        if (!/Timeout/.test(message)) return fail(message);
        // The page took the call's whole time to handle the text: it may hold it, or part of it
        if ((await fieldText(handle).catch(() => undefined)) !== text) {
          return fail(`the page did not finish taking the text within ${timeout}ms: the field may hold part of it, or the old text — look at it before typing again`);
        }
      }
      // A field may rewrite or refuse what is typed (TronLink drops the commas
      // from an amount: "1,5" becomes 15; it ignores more decimals than the
      // token has): what it holds is what would be sent. Spaces around it do
      // not count on TronLink's own pages (it trims an address), nor letter case in an EVM
      // address (written with its checksum capitals); elsewhere it does. In an
      // editable element, line breaks and runs of spaces do not count either
      // (its text comes back with the page's own)
      await sleep(SETTLE_MS);
      if (await movedOn(start)) return fail(TYPED_THEN_MOVED);
      // The field typed into is the one read back, while the page still
      // shows it — whatever else the page shows that the selector would find.
      // Hidden, it is not shown to hold the text. Removed (the page drew the
      // form anew), no other field is taken for it: the one the selector
      // finds now may be the same field drawn anew, or another record's that
      // holds the same text — the page does not tell which, so the caller looks
      if (!(await attached(handle))) {
        return fail('the page removed the field right after the text was typed (it drew the form anew, or took the row away): ' +
          'whether a field shown now holds the text cannot be told from here. Look at the page before going on');
      }
      if (!(await handle.isVisible().catch(() => false))) {
        return fail('the field is no longer shown: the page hid it right after the text was typed. Look at it before typing again');
      }
      const shown = handle;
      const editableElement = await shown.evaluate((el) => (el as HTMLElement).isContentEditable).catch(() => false);
      const onWalletPage = sessionManager.isWalletOwnPage(start.page);
      const shape = (value: string) => {
        // (spaces around the text: dropped by TronLink's own fields, part of the text anywhere else)
        // (a line break typed as \r\n is held as \n by a text area: the same text)
        const lines = value.replace(/\r\n?/g, '\n');
        const trimmed = editableElement ? lines.replace(/\s+/g, ' ').trim() : onWalletPage ? lines.trim() : lines;
        return /^0x[0-9a-f]{40}$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
      };
      // The wallet's own transfer form (on the extension's page, not a site's
      // field that looks like it): its amount field writes a number its own
      // way — the whole part with thousands separators (1000 shows as
      // 1,000), zeros in front dropped (001.25 shows as 1.25) — and holds the
      // same amount. Not so a comma that was typed ("1,5", which TronLink
      // makes 15). Anywhere else the text counts as typed: a field that
      // rewrites a number (an order id made 123,456) has changed it
      const transferField = !sessionManager.isWalletOwnPage(start.page) ? undefined
        : await shown.evaluate((el, fields) => fields.find((field) => (el as Element).matches(field)), [RECIPIENT_FIELD, AMOUNT_FIELD]).catch(() => undefined);
      const held = await fieldText(shown).catch(() => undefined);
      const asTyped = held !== undefined && shape(held) === shape(text);
      const grouped = held !== undefined && THOUSANDS.test(held.trim()) ? held.trim().replace(/,/g, '') : held?.trim();
      const sameAmount = transferField === AMOUNT_FIELD && plainNumber(asked) !== undefined && grouped !== undefined && plainNumber(grouped) === plainNumber(asked);
      if (held === undefined || (!asTyped && !sameAmount)) {
        return fail(held !== undefined && THOUSANDS.test(held.trim()) && grouped === asked.trim()
          ? 'the field shows the number typed with thousands separators: the same amount, if it is one — but not the text typed, ' +
            'if that was to be kept as it is (an id). Nothing more was typed: look at the field before going on'
          : 'the field does not hold the text typed: the page changed or refused it (a number with a comma, ' +
            'more decimals than allowed, too long, letters changed…). Look at the field before going on');
      }
      // On the wallet's transfer form, what was asked for is noted on its two
      // fields (a property of the field): the transfer flows check the
      // confirm page against it — not against what the field holds later,
      // which the page may have changed — and take the note off as they read
      // it. Nothing is noted on any other field (a password, a site's form)
      if (transferField) {
        await shown.evaluate((el, typed) => { (el as { __tlmcpTyped?: string }).__tlmcpTyped = typed; }, asked).catch(() => {});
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

  // Waiting for an element to show takes the first that is visible, as
  // clicking and typing do: a page may keep two of a kind and show one (a
  // desktop and a mobile field) — core waits for the first in the page, be it
  // the hidden one, until it times out. Waiting for it to be hidden waits
  // until none is visible (core: until the first in the page is — while
  // another loading sign still shows). Other states are core's
  wrap('wait_for', async (input, core) => {
    const state = input.state ?? 'visible';
    if (!['visible', 'hidden', 'attached', 'detached'].includes(state as string) || !sessionManager.hasActiveSession() || validateTargetSelection(input).valid !== true) {
      return core(input);
    }
    const selector = targetSelector(input);
    if (!selector) return core(input); // core says the reference is not known
    const target = getTargetLabel(input);
    const sessionId = sessionManager.getSessionId();
    const timeout = callTimeout(input);
    const deadline = Date.now() + timeout;
    try {
      // (the locator is looked up anew at each look: "the first visible one" is hidden once there is none)
      const all = sessionManager.getPage().locator(selector);
      const locator = (state === 'visible' || state === 'hidden' ? all.filter({ visible: true }) : all).first();
      // In short turns: a client that cancels is not left waiting, with the page held, for the rest of the time
      for (;;) {
        const there = await locator.waitFor({ state: state as 'visible' | 'hidden' | 'attached' | 'detached', timeout: timeLeft(deadline) }).then(() => true, (error) => {
          if (/Timeout/.test(String(error))) return false;
          throw error;
        });
        if (there) return createSuccessResponse({ found: true, target, state }, sessionId);
        if (isRequestCancelled()) return createErrorResponse(ErrorCodes.TL_WAIT_TIMEOUT, `Wait for ${target} cancelled by the client`, { target, state }, sessionId);
        if (Date.now() >= deadline) throw new Error(`locator.waitFor: Timeout ${timeout}ms exceeded.`);
      }
    } catch (error) {
      return createErrorResponse(ErrorCodes.TL_WAIT_TIMEOUT, `Wait timeout for ${target} (state: ${state}): ${firstLine(error)}`, { target, state }, sessionId);
    }
  });

  // Text typed key by key: a client that cancels gets no more keys typed
  wrap('keyboard', async (input, core) => {
    if (!sessionManager.hasActiveSession() || typeof input.text !== 'string' || input.text === '' || input.key) return core(input);
    const sessionId = sessionManager.getSessionId();
    const delay = typeof input.delay === 'number' && input.delay > 0 ? input.delay : 0;
    const keys = [...input.text];
    try {
      const page = sessionManager.getPage();
      for (const [typed, key] of keys.entries()) {
        if (isRequestCancelled()) {
          return createErrorResponse(ErrorCodes.TL_KEYBOARD_FAILED, `Keyboard action cancelled by the client: ${typed} of ${keys.length} characters were typed.`, undefined, sessionId);
        }
        await page.keyboard.type(key, { delay });
      }
      return createSuccessResponse({ executed: true, textLength: input.text.length }, sessionId);
    } catch (error) {
      return createErrorResponse(ErrorCodes.TL_KEYBOARD_FAILED, `Keyboard action failed: ${firstLine(error)}`, undefined, sessionId);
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
    const limit = (typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : DEFAULT_EVALUATE_TIMEOUT_MS) + UNRESPONSIVE_GRACE_MS;
    // A script cannot be stopped from here: the page is told that its client
    // gave up, for a script that waits before it clicks (the flows' own do) to
    // see. Each is named, so that cancelling one does not stop another
    if (String(input.script).includes(CALL_NAME)) {
      const call = randomUUID();
      input = { ...input, script: String(input.script).replaceAll(CALL_NAME, call) };
      onRequestCancelled(() => {
        void page.evaluate((call) => { const w = window as { __tlmcpCancelled?: string[] }; (w.__tlmcpCancelled ??= []).push(call); }, call).catch(() => {});
      });
    }
    const response = await within(core(input), limit);
    if (response) return response;
    unresponsivePage = page;
    return createErrorResponse(ErrorCodes.TL_EVALUATE_FAILED, `Evaluate failed: the script was still running after ${limit}ms. ${PAGE_UNRESPONSIVE}`, undefined, sessionManager.getSessionId());
  });

  // Core closes the connection already open before it looks at the address,
  // and a connection the client gave up on would still open after its answer
  wrap('multisig_connect_ws', async (input, core) => {
    try {
      assertTronAddress('address', input.address);
    } catch (error) {
      return createErrorResponse(ErrorCodes.TL_MULTISIG_WS_FAILED, `Failed to connect multisig WebSocket: ${(error as Error).message} The connection already open, if any, was left as it was.`, undefined, sessionManager.getSessionId());
    }
    let connecting = true;
    onRequestCancelled(() => { if (connecting) multiSigCapability?.disconnectWebSocket(); });
    const response = await core(input);
    connecting = false;
    return response;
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
  /** The calls that say which page is to be the active one. */
  const CHOOSES_PAGE = new Set(['launch', 'navigate', 'switch_to_tab', 'close_tab', 'wait_for_notification']);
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
  /** A call refused before its tool ran, written to the history — by the names of its fields alone (what they hold was not checked, and is not kept). */
  const recordUnrun = (name: string, input: Record<string, unknown>, refusal: ToolResponse) => {
    const fields = Object.fromEntries(Object.keys(input ?? {}).map((field) => [field, '[not recorded]']));
    return recordedApart(() => recordCall(name, fields, refusal, Date.now()));
  };
  const refusedUnrun = async (name: string, input: Record<string, unknown>, refusal: ToolResponse): Promise<ToolResponse> => {
    await recordUnrun(name, input, refusal);
    return refusal;
  };
  const dispatchOnPage = async (requestedName: string, input: Record<string, unknown>): Promise<ToolResponse> => {
    // Core's routing also accepted tool names without the prefix
    const name = requestedName.startsWith(prefix) ? requestedName : `${prefix}${requestedName}`;
    const walletHandler = walletHandlers.get(name);
    if (walletHandler) {
      // These take no input: a field given to one (an address, to connect "as") would be dropped unseen
      const given = Object.keys(input ?? {});
      if (given.length > 0) return refusedUnrun(name, input, invalidInput(`Invalid input: ${requestedName} takes no fields (given: ${given.join(', ')})`));
      const startedAt = Date.now();
      const connected = (await walletHandler(input)) as ToolResponse;
      await recordedApart(() => recordCall(name, {}, connected, startedAt));
      // The client is told the account here too: the chain tools then act for it without asking back
      const address = (connected as { result?: { address?: unknown } }).result?.address;
      if (connected.ok && typeof address === 'string') onChainCapability?.accountTold(address);
      return connected;
    }

    const coreHandler = coreHandlers.get(name);
    if (!coreHandler) return refusedUnrun(name, input, invalidInput(`Unknown tool: ${requestedName}`));

    const baseName = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (UNSUPPORTED_TOOLS[baseName]) {
      return refusedUnrun(name, input, createErrorResponse(ErrorCodes.TL_CAPABILITY_NOT_AVAILABLE, UNSUPPORTED_TOOLS[baseName], undefined, getSessionManager().getSessionId()));
    }
    // Core takes "no tab named" for the first one open — the wallet's own page, closed or switched to unasked
    if ((baseName === 'close_tab' || baseName === 'switch_to_tab') && !input.role && !(typeof input.urlPattern === 'string' && input.urlPattern.trim())) {
      return refusedUnrun(name, input, invalidInput(`Invalid input: ${requestedName} needs the tab it is for: a role, or a urlPattern that is not empty`));
    }
    // A time to wait is a whole number of milliseconds a timer can hold: any
    // other (0, a fraction, 2^31 or more) ends at once, the action still under way
    if (typeof input.timeout === 'number' && !(Number.isInteger(input.timeout) && input.timeout > 0 && input.timeout <= MAX_TIMEOUT_MS)) {
      return refusedUnrun(name, input, invalidInput(`Invalid input: timeout must be a whole number of milliseconds between 1 and ${MAX_TIMEOUT_MS}`));
    }
    // Bound batch inputs before validating them: every item is validated, run and recorded
    const batchField = BATCH_FIELDS[baseName];
    const batch = batchField ? input[batchField] : undefined;
    if (Array.isArray(batch) && batch.length > MAX_BATCH_SIZE) {
      return refusedUnrun(name, input, invalidInput(`Invalid input: ${batchField} lists ${batch.length} items; at most ${MAX_BATCH_SIZE} are allowed per call`));
    }

    // Replacing core's CallTool handler also skips its input validation — run it here
    // — strictly: a misspelt field ("addr") must not pass as "no address given"
    const declared = (schemas as Record<string, (InputSchema & { strict?: () => InputSchema }) | undefined>)[baseName];
    const schema = declared?.strict ? declared.strict() : declared;
    const parsed = schema?.safeParse(input);
    if (parsed && !parsed.success) {
      const issues = parsed.error.issues.slice(0, MAX_REPORTED_ISSUES);
      const omitted = parsed.error.issues.length - issues.length;
      const refusal = invalidInput(
        `Invalid input: ${JSON.stringify(issues)}${omitted > 0 ? ` (and ${omitted} more problems)` : ''}`,
        { issues },
      );
      // In the history too (a batch's step refused for its input is where the batch stopped)
      // — by the names of its fields alone: the store keeps what a field holds out by the field's name,
      // and a misspelt one ("txt" for a password typed) would be written as it is
      const fields = Object.fromEntries(Object.keys(input ?? {}).map((field) => [field, '[not recorded: invalid input]']));
      // (nor does its error, which quotes what a field was given)
      const recorded = invalidInput(`Invalid input (fields: ${Object.keys(fields).join(', ') || 'none'}): ${(issues as Array<{ path: Array<string | number>; code: string }>).map((issue) => `${issue.path.join('.') || 'input'}: ${issue.code}`).join('; ')}`);
      await recordedApart(() => recordCall(name, fields, recorded, Date.now()));
      return refusal;
    }

    // While a session is open, core reads the page after every call, also for tools that do not use the browser
    if (unresponsivePage && baseName !== 'cleanup') {
      const frozen = !unresponsivePage.isClosed() && (await within(unresponsivePage.evaluate('1').catch(() => 1), UNRESPONSIVE_GRACE_MS)) === undefined;
      if (frozen) {
        const refusal = createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR, PAGE_UNRESPONSIVE, undefined, getSessionManager().getSessionId());
        await recordedApart(() => recordCall(name, input, refusal, Date.now())); // (in a batch too: see recordedApart)
        return refusal;
      }
      unresponsivePage = undefined;
    }

    // A reference is of one window: not used in another (its selector finds
    // the element it was given for, not a copy of it: see the session manager)
    if (typeof input.a11yRef === 'string' && input.a11yRef && sessionManager.hasActiveSession()) {
      const problem = sessionManager.a11yRefProblem(input.a11yRef);
      if (problem) {
        const refusal = createErrorResponse(ErrorCodes.TL_TARGET_NOT_FOUND, problem.replace(/^./, (c) => c.toUpperCase()), undefined, sessionManager.getSessionId());
        await recordedApart(() => recordCall(name, input, refusal, Date.now())); // (in a batch too: see recordedApart)
        return refusal;
      }
    }

    const startedAt = Date.now();
    /** The handler's answer — for a call sent while a batch has the page, the refusal (which is recorded: the handler did not run). */
    const answerOf = async (): Promise<ToolResponse> => {
      const call = () => coreHandler(input); // (within withToolInput, below)
      if (!PAGE_ACTIONS.has(baseName) || inBatch.getStore()) return (await call()) as ToolResponse;
      let refused = false;
      const answer = (await pageTurns.single(call, () => { refused = true; return batchRunning(); })) as ToolResponse;
      if (refused) await recordCall(name, input, answer, startedAt);
      return answer;
    };
    /**
     * A call that tells what the page shows reads it several times (its
     * address, its test ids, its tree). What it read of a page that closed
     * meanwhile (a popup closing itself) is partly of the page it went on in,
     * and of a page that moved on to another screen or address, partly of
     * each: neither is told as one page's.
     */
    const readOf = async (): Promise<ToolResponse> => {
      // Any navigation: with "?order=A" become "?order=B", the address read is of one record and the content of the other.
      // Of the pages the call reads — not always the active one: a screenshot
      // can be asked of another page, and the wallet's state is read from the
      // wallet's page whichever is active
      const navigated = new Set<Page>();
      const watched: Array<[Page, (frame: Frame) => void]> = [];
      if (sessionManager.hasActiveSession()) {
        for (const page of sessionManager.openPages()) {
          const onNavigated = (frame: Frame) => { if (frame === page.mainFrame()) navigated.add(page); };
          page.on('framenavigated', onNavigated);
          watched.push([page, onNavigated]);
        }
      }
      let answer: ToolResponse;
      let alsoRead: Page[] = [];
      try {
        if (watched.length > 0) alsoRead = sessionManager.pagesReadBy(baseName, input.target);
        answer = await answerOf();
      } finally {
        for (const [page, onNavigated] of watched) page.off('framenavigated', onNavigated);
      }
      // Every page that was read: the active one, if the call used it (a
      // screenshot asked of another page does not), and those besides
      const read = answer.ok ? [...new Set([sessionManager.firstPageOfCall(), ...alsoRead])].filter((page): page is Page => page !== undefined) : [];
      const movedOn = read.some((page) => navigated.has(page));
      // (a page that is closing fails to answer a moment before it counts as
      // closed, and counts as closed a moment after it has stopped showing anything)
      const answers = await Promise.all(read.map((page) => within(page.evaluate('1').then(() => true, () => false), UNRESPONSIVE_GRACE_MS)));
      if (answers.includes(false) || read.some((page) => page.isClosed())) {
        return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR,
          'The page closed while it was being read (a popup that closed itself?): what was read is not told. Read again, to see the page that is active now',
          undefined, sessionManager.getSessionId());
      }
      if (movedOn) {
        return createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR,
          'The page moved on to another screen or address while it was being read: what was read is partly of each, and is not told. Read again',
          undefined, sessionManager.getSessionId());
      }
      return answer;
    };
    let response: ToolResponse;
    try {
      // Core records a call as its own handler answered it: the one record
      // of the call is written with the answer the caller gets (a read
      // refused here, a screen that did not stay open, is no success)
      const answered = async () => {
        const answer = await (PAGE_READS.has(baseName) ? readOf() : answerOf());
        if (!answer.ok && answer.error?.message.includes('TL_CHAIN_PRIVATE_KEY')) {
          answer.error.message = ON_CHAIN_NOT_CONFIGURED_MESSAGE;
        }
        // An unknown outcome is no "Failed to …"
        if (!answer.ok && answer.error) answer.error.message = withoutFailurePrefix(answer.error.message);
        return answer;
      };
      response = await withToolInput(input, () => withFinalOutcome(
        knowledgeStore, answered,
        // (a batch: which step failed, not what that step said — it may quote
        // what it was given, and its own record has what may be kept of it)
        (final) => (final.ok ? undefined : {
          ok: false, errorCode: final.error?.code,
          errorMessage: baseName === 'run_steps' && final.error?.code === ErrorCodes.TL_BATCH_STEP_FAILED ? final.error.message.split(': ')[0] : final.error?.message,
        }),
      ));
    } catch (error) {
      // Core's own CallTool turned a thrown error into an error response; keep doing so
      const message = error instanceof Error ? error.message : String(error);
      // (in the history too, by its fields' names: the call made no record of its own)
      return refusedUnrun(name, input, createErrorResponse(ErrorCodes.TL_INTERNAL_ERROR, message, undefined, getSessionManager().getSessionId()));
    }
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
  /** The tools that prepare a transaction (to be confirmed in TronLink, or handed to co-signers). */
  const PREPARES_TRANSACTION = new Set(['chain_send', 'chain_stake', 'chain_resource', 'chain_swap', 'chain_swap_v3', 'chain_setup_multisig', 'chain_create_multisig_tx']);
  /** Whether a step prepares one: not a query of delegations, nor a swap's estimate, which only read. */
  const preparesTransaction = (baseName: string, stepInput: Record<string, unknown> | undefined) =>
    PREPARES_TRANSACTION.has(baseName) &&
    !(baseName === 'chain_resource' && stepInput?.action === 'query') &&
    !((baseName === 'chain_swap' || baseName === 'chain_swap_v3') && stepInput?.action !== 'execute');
  coreHandlers.set(`${prefix}run_steps`, (input) => {
    const { steps, stopOnError = true } = input as {
      steps: Array<{ tool: string; input: Record<string, unknown> }>;
      stopOnError?: boolean;
    };
    const actsOnPage = steps.some(({ tool }) => USES_PAGE.has(tool.startsWith(prefix) ? tool.slice(prefix.length) : tool));
    const run = () => inBatch.run(actsOnPage, async () => {
      const startTime = Date.now();
      const results: Array<{ step: number; tool: string; ok: boolean; result?: unknown; error?: string }> = [];
      // The page the batch is on: the active one as it starts (one already
      // closed is left for the wallet's page, as for any call), then the one
      // a step of its own chooses. Kept here: after any call, core looks at
      // the page, and takes another for one that has closed
      // (Each step is a call of its own, with its own page: the batch's is
      // read from what the steps leave as the active page, not from the page
      // this call — the batch — started on)
      let transactionStepFailed = false;
      let batchPage: Page | undefined;
      if (actsOnPage && sessionManager.hasActiveSession()) {
        batchPage = await sessionManager.withCallPage(async () => sessionManager.getPage()).catch(() => undefined); // none left: the steps say so
      }
      for (let i = 0; i < steps.length; i++) {
        const { tool, input: stepInput } = steps[i];
        const name = tool.startsWith(prefix) ? tool : `${prefix}${tool}`;
        const baseName = name.slice(prefix.length);
        // Once the client has cancelled, the remaining steps are not run, whatever stopOnError says
        const cancelled = isRequestCancelled();
        // The page the batch was on closed between two of its steps (a popup,
        // once answered): what its earlier steps told was of that page. The
        // next goes on in another only if it says which (a navigation, a switch of tab)
        const pageGone = USES_PAGE.has(baseName) && !CHOOSES_PAGE.has(baseName) && batchPage?.isClosed() === true;
        // A refusal is given once ("that transfer went through: do not send it
        // again", "the account was switched"), to be read before going on. In
        // a batch that goes on after errors, the next step would be the
        // "again" — sent before the caller has read anything
        const heldBack = !cancelled && !pageGone && preparesTransaction(baseName, stepInput) && transactionStepFailed;
        const response = cancelled
          ? createErrorResponse(ErrorCodes.TL_BATCH_STEP_FAILED, 'Cancelled by the client', undefined, getSessionManager().getSessionId())
          : name === `${prefix}run_steps`
            ? invalidInput('run_steps cannot be nested')
            : pageGone
              ? createErrorResponse(ErrorCodes.TL_BATCH_STEP_FAILED,
                'The page this batch was working on has closed (a popup that closed itself?): this step was not run on another page in its place. ' +
                'Say which page to go on with (tl_switch_to_tab, tl_navigate), then go on', undefined, getSessionManager().getSessionId())
              : heldBack
                ? createErrorResponse(ErrorCodes.TL_BATCH_STEP_FAILED,
                  'Not run: an earlier step of this batch that was to prepare a transaction failed, and what it said has not reached you yet ' +
                  '(a transfer that went through already, an account that was switched). Read it, then send this step again if it still applies',
                  undefined, getSessionManager().getSessionId())
                : await dispatch(name, stepInput ?? {});
        if (preparesTransaction(baseName, stepInput) && !response.ok) transactionStepFailed = true;
        // A step that was not run has no record of its own making: written here (the history then has where the batch stopped)
        if (cancelled || pageGone || heldBack || name === `${prefix}run_steps`) {
          await recordUnrun(name, stepInput ?? {}, response);
        }
        // (a step that failed to choose a page has chosen none)
        if (CHOOSES_PAGE.has(baseName) && response.ok) batchPage = sessionManager.currentActivePage();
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
    // The batch has a record of its own, whatever came of it (by its tools
    // alone: its steps have their own records)
    const startedAt = Date.now();
    return Promise.resolve(actsOnPage ? pageTurns.batch(run, pageInUse) : run()).then(async (response) => {
      await recordCall(`${prefix}run_steps`, { steps: steps.map(({ tool }) => ({ tool })) }, response as ToolResponse, startedAt);
      return response;
    });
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
