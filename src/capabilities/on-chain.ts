import { addressToHex, hexToAddress, assertRawTransfer, assertTransactionId, assertTronAddress, base58CheckDecode, blockTransactionId, extendTransactionExpiration, transactionsRoot } from './tron-crypto.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { isRequestCancelled, keptForRequest, oldestRequestRunning, onRequestAnswered, onRequestCancelled, onRequestRead, requestOrder, requestsMade, type Wallet } from '../wallet.js';
import { fetchWithTimeout } from './http.js';
import type {
  OnChainCapability,
  ChainAccountInfo,
  ChainStakingInfo,
  ChainSwapV3Params,
  ChainSwapV3Result,
  ChainTokensInfo,
  ChainSendParams,
  ChainTxResult,
  ChainTransactionInfo,
  ChainHistoryParams,
  ChainTransactionList,
  ChainStakeParams,
  ChainResourceParams,
  ChainResourceResult,
  ChainSwapParams,
  ChainSwapResult,
  ChainSetupMultisigParams,
  ChainCreateMultisigTxParams,
  ChainUnsignedTxResult,
  ChainSignMultisigTxParams,
  ChainSignedTxResult,
} from '@tronlink/tronlink-mcp-core';

// ── Configuration ──────────────────────────────────────────

export interface OnChainConfig {
  /** Wallet instance for signing */
  wallet: Wallet;
  /** TronGrid full-node URL, e.g. https://nile.trongrid.io */
  tronGridUrl: string;
  /** Optional TronGrid API key (required on mainnet) */
  tronGridApiKey?: string;
  /** Network id (e.g. "tron:nile") — detected from tronGridUrl if omitted */
  network?: string;
  /** Optional SunSwap V2 router address (base58) — defaults to the official router for the detected network */
  sunswapRouter?: string;
  /** Optional SunSwap V3 SwapRouter address (base58) — defaults to the official router for the detected network */
  sunswapV3Router?: string;
  /** WTRX address — auto-detected from network if omitted */
  wtrxAddress?: string;
  /** Highest slippage tolerance (percent) a swap may request — defaults to 5 */
  maxSlippagePercent?: number;
}

// ── Network-aware SunSwap constants ──
// Router addresses follow SunSwap's official contract lists:
//   V2: https://docs.sun.io/protocols/sunswap-v2/reference/contract/
//   V3: https://docs.sun.io/protocols/sunswap-v3/reference/contract/

interface SwapNetworkConstants {
  wtrx: string;
  v2Router: string;
  v3Router: string;
  routerApiUrl: string;
  trxAddress: string;
}

/** The address the Router API uses for TRX itself (the zero address) */
const TRX_ADDRESS = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';

const SWAP_MAINNET: SwapNetworkConstants = {
  wtrx: 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR',
  v2Router: 'TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq',
  v3Router: 'TQAvWQpT9H916GckwWDJNhYZvQMkuRL7PN',
  routerApiUrl: 'https://rot.endjgfsv.link',
  trxAddress: TRX_ADDRESS,
};

const SWAP_NILE: SwapNetworkConstants = {
  wtrx: 'TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a',
  v2Router: 'TYMjxCXfqLpMWW1QToP6hbcjpion7EE25p',
  v3Router: 'TFkswj6rUfK3cQtFGzungCkNXxD2UCpEVD',
  routerApiUrl: 'https://tnrouter.endjgfsv.link',
  trxAddress: TRX_ADDRESS,
};

/** Genesis block IDs, which identify the chain a node serves. */
const GENESIS_BLOCK_IDS: Record<string, string> = {
  'tron:mainnet': '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc',
  'tron:nile': '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc',
  'tron:shasta': '0000000000000000de1aa88295e1fcf982742f773e0419c5a9c134c994a9059e',
};

/** Network id ("tron:nile") from a keyword in the URL, mainnet otherwise. */
function detectNetworkId(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes('nile')) return 'tron:nile';
  if (lower.includes('shasta')) return 'tron:shasta';
  return 'tron:mainnet';
}

function detectNetwork(tronGridUrl: string): 'mainnet' | 'nile' {
  const lower = tronGridUrl.toLowerCase();
  if (lower.includes('nile')) return 'nile';
  return 'mainnet';
}

function getSwapConstants(tronGridUrl: string, network?: string): SwapNetworkConstants {
  return detectNetwork(network ?? tronGridUrl) === 'nile' ? SWAP_NILE : SWAP_MAINNET;
}

// ── SunSwap Router API (from sun-mcp-server) ───────────────

interface RouterAPIRoute {
  amountIn: string;
  amountInRaw: string;
  amountOut: string;
  amountOutRaw: string;
  tokens: string[];
  symbols: string[];
  poolVersions: string[];
  /** Fee tier of each hop (hundredths of a basis point), aligned with `tokens` */
  poolFees?: string[];
  impact: string;
}

interface RouterAPIResponse {
  code: number;
  message: string;
  data: RouterAPIRoute[];
}

async function fetchRouterAPI(
  baseUrl: string,
  fromToken: string,
  toToken: string,
  amountIn: string,
  poolTypes: string,
): Promise<RouterAPIResponse> {
  const url = new URL('/swap/routerUniversal', baseUrl);
  url.searchParams.append('fromToken', fromToken);
  url.searchParams.append('toToken', toToken);
  url.searchParams.append('amountIn', amountIn);
  url.searchParams.append('typeList', poolTypes);
  url.searchParams.append('maxCost', '3');
  url.searchParams.append('includeUnverifiedV4Hook', 'true');

  const response = await fetchWithTimeout('SunSwap router API', url.toString(), {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(
      `The SunSwap quote service (${url.host}) answered HTTP ${response.status}. It may be temporarily unavailable — try again later.`,
    );
  }

  const data = (await response.json()) as RouterAPIResponse;
  if (data?.code !== 0) {
    throw new Error(`The SunSwap quote service (${url.host}) reported an error: ${data?.message ?? 'its answer is no quote'}`);
  }
  return data;
}

/**
 * Router API pool types for each swap tool. WTRX is the TRX ⇄ WTRX wrapping
 * step, which the routers perform themselves.
 */
const V2_POOL_TYPES = 'SUNSWAP_V2,WTRX';
const V3_POOL_TYPES = 'SUNSWAP_V3,WTRX';

/**
 * The token path and pool versions of a route, with TRX replaced by WTRX and
 * the wrapping steps removed — the path a router contract is called with.
 */
function routeHops(route: RouterAPIRoute, trx: string, wtrx: string): { path: string[]; versions: string[]; fees: number[] } {
  const tokens = route.tokens.map((t) => (t === trx ? wtrx : t));
  const path = tokens.slice(0, 1);
  const versions: string[] = [];
  const fees: number[] = [];
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] === path[path.length - 1]) continue; // TRX ⇄ WTRX
    path.push(tokens[i]);
    versions.push(String((route.poolVersions as unknown[] | undefined)?.[i - 1]).toLowerCase());
    fees.push(Number(route.poolFees?.[i - 1]));
  }
  return { path, versions, fees };
}

/**
 * The route with the highest quoted output among those `accept` allows.
 * Only routes that swap exactly `quoted` — its tokens and amount — count.
 */
function bestRouteWhere(
  routes: RouterAPIRoute[],
  accept: (versions: string[], fees: number[]) => boolean,
  quoted: { from: string; to: string; amountIn: bigint },
  trx: string,
  wtrx: string,
): { route: RouterAPIRoute; path: string[] } | undefined {
  const [from, to] = [quoted.from, quoted.to].map((t) => (t === trx ? wtrx : t));
  let best: { route: RouterAPIRoute; path: string[]; out: bigint } | undefined;
  for (const route of routes) {
    if (!Array.isArray(route.tokens) || String(route.amountInRaw) !== String(quoted.amountIn)) continue;
    const { path, versions, fees } = routeHops(route, trx, wtrx);
    if (path[0] !== from || path[path.length - 1] !== to) continue;
    if (versions.length === 0 || !accept(versions, fees)) continue;
    // An unusable quote is still returned, so the swap is refused with that reason
    const out = /^\d+$/.test(String(route.amountOutRaw)) ? BigInt(route.amountOutRaw) : -1n;
    if (!best || out > best.out) best = { route, path, out };
  }
  return best;
}

// ── Helpers ────────────────────────────────────────────────

const SUN_PER_TRX = 1_000_000;

// ── Swap slippage bounds (percent) ──
const DEFAULT_SLIPPAGE_PERCENT = 0.5;
const MIN_SLIPPAGE_PERCENT = 0.01;
const DEFAULT_MAX_SLIPPAGE_PERCENT = 5;
/** A tolerance is taken to a millionth of a percent: 0.015 % is 0.015 %, not rounded to a whole basis point (0.02 %). */
const SLIPPAGE_UNITS_PER_PERCENT = 1_000_000;

/**
 * Minimum acceptable output for a swap, given the quoted output and a
 * validated slippage tolerance: never less than the tolerance allows (the
 * part taken off is rounded down).
 */
function minAmountOut(expectedOutRaw: string, slippagePercent: number): bigint {
  if (!/^\d+$/.test(String(expectedOutRaw)) || BigInt(expectedOutRaw) === 0n) {
    throw new Error(
      `The swap route quotes no usable output (${JSON.stringify(expectedOutRaw)}); ` +
      'not sending a swap without price protection.',
    );
  }
  const expectedOut = BigInt(expectedOutRaw);
  // Read off the number as it is written (0.015, not the binary fraction just
  // under it), what is finer than the unit cut off: never looser than asked
  const [whole, fraction = ''] = String(slippagePercent).split('.');
  const tolerance = BigInt(whole) * BigInt(SLIPPAGE_UNITS_PER_PERCENT) + BigInt(fraction.slice(0, 6).padEnd(6, '0'));
  return expectedOut - (expectedOut * tolerance) / BigInt(100 * SLIPPAGE_UNITS_PER_PERCENT);
}

/** Validate a swap's tokens and amount; amounts are in the input token's smallest unit. */
function validateSwapTokens(params: { from_token: string; to_token: string; amount: string }): {
  amountIn: bigint;
  isTrxIn: boolean;
  isTrxOut: boolean;
} {
  // The Router API's TRX address means TRX too — as a token it would be the zero address
  const isTrx = (token: string) => String(token).toUpperCase() === 'TRX' || token === TRX_ADDRESS;
  const isTrxIn = isTrx(params.from_token);
  const isTrxOut = isTrx(params.to_token);
  if (!isTrxIn) assertTronAddress('from_token', params.from_token);
  if (!isTrxOut) assertTronAddress('to_token', params.to_token);
  if ((isTrxIn && isTrxOut) || (!isTrxIn && !isTrxOut && to20ByteHex(params.from_token) === to20ByteHex(params.to_token))) {
    throw new Error('from_token and to_token must be different.');
  }
  // TRX input travels as call_value, a JSON number
  const amountIn = parseTokenAmount('amount', params.amount, isTrxIn ? BigInt(Number.MAX_SAFE_INTEGER) : MAX_UINT256);
  return { amountIn, isTrxIn, isTrxOut };
}

/**
 * Extra lifetime given to a transaction before it is sent to the wallet.
 * Nodes build transactions that expire in ~60s; the user gets up to 5 minutes
 * to confirm in TronLink, so the transaction must outlive that window.
 */
const SIGNING_WINDOW_MS = 10 * 60 * 1000;

/** How far past its expiration the chain must be before an unsettled transaction counts as expired. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** How often / how long to look for a transaction on-chain after an unclear broadcast (a block is ~3s). */
const BROADCAST_LOOKUP_INTERVAL_MS = 3000;
const BROADCAST_LOOKUP_ATTEMPTS = 3;

/** How long to wait for a contract call's execution result after broadcasting (attempts × interval). */
const EXECUTION_LOOKUP_ATTEMPTS = 10;

/**
 * How long the next transaction waits for the block of an earlier one to be
 * final (it takes about a minute from when it lands), lookups included:
 * within the minute an MCP client waits for an answer by default.
 */
const FINALITY_WAIT_MS = 36 * 1000;

/** A block every 3 seconds; and a day of them, more than the slots left without one could ever add up to. */
const BLOCK_INTERVAL_MS = 3000;
const BLOCKS_PER_DAY = 28_800;

/** Marks a fingerprint of chain_get_history's own, which carries the cursors of both of its lists. */
const HISTORY_CURSOR = 'tl1:';

/**
 * JSON, with the whole numbers too large for a JSON number (above 2^53) kept
 * as their digits: a balance or an amount would lose its last ones.
 */
function parseExact(text: string): any {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    (typeof value === 'number' && !Number.isSafeInteger(value) && /^\d+$/.test(context?.source ?? '') ? context!.source : value));
}

/** An amount of SUN as told in a result: a number, or its digits where a number would lose some. */
const sunTold = (sun: bigint): number => (sun <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(sun) : (String(sun) as unknown as number));
/** An amount of SUN in TRX, exactly. */
const sunToTrx = (sun: bigint): string => `${sun / BigInt(SUN_PER_TRX)}.${String(sun % BigInt(SUN_PER_TRX)).padStart(6, '0')}`.replace(/\.?0+$/, '');

/** An account's TRX balance in SUN, as a node gives it (none for an account without TRX). */
function sunBalanceOf(account: any): bigint {
  const balance = account?.balance ?? 0;
  if (!/^\d+$/.test(String(balance))) throw new Error(`The node answered with a balance that is no amount (${JSON.stringify(balance)}): nothing was done.`);
  return BigInt(balance);
}

/** Whether a node's answer names this transaction (hex, in either case). */
const sameId = (id: unknown, txId: string) => typeof id === 'string' && id.toLowerCase() === txId.toLowerCase();

/** A broadcast whose outcome is not known yet: the transaction may still land. */
export class OutcomeUnknownError extends Error {}

/** A transaction the node refused, or whose contract call failed in its block. */
class DidNotHappenError extends Error {}

/** A contract call that failed in a block not final yet: it may still land again, and succeed. */
class FailedInBlockError extends DidNotHappenError {}

/**
 * A transaction sent whose outcome is not final yet. `told`: what its reply
 * told of it, from a block not final yet (none, if the reply told no outcome).
 */
type Unsettled = {
  expiration: number;
  approval: boolean;
  contract: boolean;
  transfer?: ExpectedTransfer;
  /** The block it was made on (raw_data's ref_block_bytes and ref_block_hash): it can only be in a block after that one. */
  ref?: { bytes: string; hash: string };
  told?: { failed: boolean; moved?: bigint };
};

/**
 * An error message without the "Failed to …: " a core tool handler puts in
 * front of every error — wrong for an unknown outcome, which is no failure:
 * the transaction may still go through, and a retry would repeat it.
 */
export function withoutFailurePrefix(message: string): string {
  return message.replace(/^Failed to [^:]*: (?=The outcome is unknown)/, '');
}

/** How the outcome of a broadcast transaction was established. */
type BroadcastStatus =
  /** contract call included in a block and executed successfully */
  | 'confirmed'
  /** contract call broadcast, but no execution result yet */
  | 'pending'
  /** not a contract call: the node validates it before accepting it */
  | 'accepted';

interface BroadcastOutcome {
  success: boolean;
  txId: string;
  status: BroadcastStatus;
  /** the events a confirmed contract call emitted */
  logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
}

/** keccak256("Transfer(address,address,uint256)"): the event a TRC20 token emits when it moves tokens. */
const TRANSFER_EVENT = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** A TRC20 transfer: what to look for in the events of the transaction that makes it. */
interface ExpectedTransfer {
  token: string;
  from: string;
  to: string;
}

/**
 * How many tokens a confirmed call made `token` move from `from` to `to`,
 * from its Transfer events. A token can refuse a transfer without reverting —
 * the call then succeeds and nothing moves — or keep part of it as a fee. Its
 * return value does not tell: USDT returns false on success.
 */
/**
 * The events a receipt records. An entry that is not one (null, a list of
 * topics that is not a list) is left out: it tells of no transfer, and must
 * not stop the rest from being read — a transfer told as failed is paid again.
 */
function eventsOf(info: any): NonNullable<BroadcastOutcome['logs']> {
  return (Array.isArray(info?.log) ? info.log : []).filter((log: any) =>
    !!log && typeof log === 'object' && typeof log.address === 'string' && Array.isArray(log.topics) && log.topics.every((topic: unknown) => typeof topic === 'string'));
}

function tokensMoved(logs: BroadcastOutcome['logs'], { token, from, to }: ExpectedTransfer): bigint {
  const [sender, recipient] = [to20ByteHex(from), to20ByteHex(to)];
  /** The token's Transfer events between two accounts, added up (one left out: from, or to, anyone). */
  const moved = (source: string | undefined, receiver?: string) => (logs ?? [])
    .filter((log) =>
      log.address?.slice(-40).toLowerCase() === to20ByteHex(token) &&
      log.topics?.[0]?.toLowerCase() === TRANSFER_EVENT &&
      (source === undefined || log.topics[1]?.slice(-40).toLowerCase() === source) &&
      (receiver === undefined || log.topics[2]?.slice(-40).toLowerCase() === receiver) &&
      /^[0-9a-f]{1,64}$/i.test(log.data ?? ''))
    .reduce((sum, log) => sum + BigInt('0x' + log.data), 0n);
  if (sender === recipient) return moved(sender, recipient);
  // What the transaction left the recipient with: all the token moved to it
  // (not always straight from the sender: some pass it through an account of
  // their own), less what it took from it again (a fee charged after the
  // transfer: 100 received, 5 moved on)
  const received = moved(undefined, recipient) - moved(recipient, recipient);
  const takenBack = moved(recipient) - moved(recipient, recipient);
  return received > takenBack ? received - takenBack : 0n;
}

/**
 * The codes java-tron answers a broadcast with when it did not take the
 * transaction in (DUP_TRANSACTION_ERROR, NOT_ENOUGH_EFFECTIVE_CONNECTION and
 * OTHER_ERROR are not among them: see `broadcast`).
 */
const NOT_TAKEN_IN = new Set([
  'SIGERROR', 'CONTRACT_VALIDATE_ERROR', 'CONTRACT_EXE_ERROR', 'BANDWITH_ERROR', 'TAPOS_ERROR',
  'TOO_BIG_TRANSACTION_ERROR', 'TRANSACTION_EXPIRATION_ERROR', 'SERVER_BUSY', 'NO_CONNECTION',
]);

/** A lookup's answer that says it knows no such transaction: java-tron answers {} — anything else is no answer. */
function knowsNone(answer: unknown): boolean {
  return !!answer && typeof answer === 'object' && !Array.isArray(answer) && Object.keys(answer).length === 0;
}

/**
 * A contract call's outcome as a record tells it, undefined while it tells
 * none: DEFAULT is java-tron's value before the call has run, no failure.
 */
function callOutcome(value: unknown): string | undefined {
  return value && value !== 'DEFAULT' ? String(value) : undefined;
}

/** Contract calls can fail during execution even after the node accepted them. */
function isContractCall(tx: Record<string, unknown>): boolean {
  const rawData = tx.raw_data as { contract?: Array<{ type?: string }> } | undefined;
  return rawData?.contract?.[0]?.type === 'TriggerSmartContract';
}

/** The Router API gives the price impact as a fraction ("-0.2047" is −20.47%). */
function impactPercent(impact: string | undefined): string | undefined {
  const fraction = Number(impact);
  return impact && Number.isFinite(fraction) ? `${(fraction * 100).toFixed(2)}%` : undefined;
}

/** Suffix for result messages of contract calls whose execution result is not known yet. */
function pendingNote(outcome: BroadcastOutcome): string {
  return outcome.status === 'pending'
    ? ` (broadcast, execution result not known yet — check transaction ${outcome.txId})`
    : '';
}

/** Node messages are usually hex-encoded UTF-8, but not always — decode only when they are. */
function decodeNodeMessage(message: unknown): string {
  const text = String(message ?? '');
  return /^(?:[0-9a-fA-F]{2})+$/.test(text) ? Buffer.from(text, 'hex').toString('utf8') : text;
}

/** Short reason for a failed contract execution, from a gettransactioninfobyid result. */
function describeExecutionFailure(info: any): string {
  const parts = [String(info.receipt?.result ?? info.result ?? 'FAILED')];
  const returned = info.contractResult?.[0];
  // Error(string) revert: selector 08c379a0 + ABI-encoded string
  const revertReason = typeof returned === 'string' && returned.startsWith('08c379a0')
    ? decodeAbiString(returned.slice(8))
    : '';
  if (revertReason) {
    parts.push(revertReason);
  } else if (info.resMessage) {
    parts.push(decodeNodeMessage(info.resMessage));
  }
  return parts.join(': ');
}

/**
 * The return value of a constant call, or undefined if the call failed. A
 * reverted call still answers `result: true` (with a message), its data being
 * the revert reason — read as a value, an allowance or a number of decimals
 * beyond any (see `constantFailure` for how a node tells the two apart).
 */
function constantValue(response: any): string | undefined {
  if (response?.result?.result !== true || constantFailure(response) !== undefined) return undefined;
  const value = response.constant_result?.[0];
  return typeof value === 'string' && /^[0-9a-fA-F]+$/.test(value) ? value : undefined;
}

/**
 * Why a call run by the node without sending it (triggerconstantcontract)
 * would fail — undefined if it would not. Nodes say it in several ways: a
 * refusal with a code, "FAILED", an outcome that is not SUCCESS, or what the
 * call returned being an error's data (Error(string), a panic, a custom
 * error: four bytes of selector before the 32-byte words).
 */
function constantFailure(response: any): string | undefined {
  const returned = typeof response?.constant_result?.[0] === 'string' ? response.constant_result[0] as string : '';
  const ret = response?.transaction?.ret?.[0];
  const error = /^[0-9a-f]*$/i.test(returned) && returned.length % 64 === 8;
  if (!(response?.result?.code !== undefined || response?.result?.result === false || ret?.ret === 'FAILED' ||
    (ret?.contractRet && ret.contractRet !== 'SUCCESS') || error)) return undefined;
  return (returned.startsWith('08c379a0') && error ? decodeAbiString(returned.slice(8)) : '') || decodeNodeMessage(response?.result?.message) ||
    (ret?.contractRet && ret.contractRet !== 'SUCCESS' ? String(ret.contractRet) : '') || 'no reason given';
}

/** Decode an ABI-encoded string return value (offset + length + data). */
function decodeAbiString(hex: string): string {
  if (!hex || hex.length < 128) return '';
  try {
    // ABI string encoding: [offset 32B][length 32B][utf8 data...]
    const lengthHex = hex.slice(64, 128);
    const strLen = Number(BigInt('0x' + lengthHex));
    if (strLen === 0 || strLen > 1000) return '';
    const dataHex = hex.slice(128, 128 + strLen * 2);
    const bytes = new Uint8Array(dataHex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(dataHex.slice(i * 2, i * 2 + 2), 16);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

// ── Input validation ──
// These values end up in transactions the user is asked to sign. The node
// accepts some invalid ones (a 0-token transfer) and rejects others only with
// a raw Java exception, so they are checked here, before the wallet is used.

/** Convert a TRX amount ("1.5" or 1.5) to SUN exactly — no rounding, no float error. */
function parseTrxAmount(field: string, value: unknown): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) {
    throw new Error(
      `Invalid ${field}: ${JSON.stringify(value)}. Must be a TRX amount with at most 6 decimals, e.g. "1.5".`,
    );
  }
  const sun = BigInt(match[1]) * BigInt(SUN_PER_TRX) + BigInt((match[2] ?? '').padEnd(6, '0'));
  if (sun === 0n) throw new Error(`Invalid ${field}: must be greater than 0.`);
  if (sun > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Invalid ${field}: ${text} TRX is too large.`);
  return Number(sun);
}

const MAX_UINT256 = (1n << 256n) - 1n;

/** A token amount in the token's smallest unit: a positive whole number. */
function parseTokenAmount(field: string, value: unknown, max = MAX_UINT256): bigint {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(text) || BigInt(text) === 0n) {
    throw new Error(
      `Invalid ${field}: ${JSON.stringify(value)}. Must be a positive whole number in the token's smallest unit ` +
      '(e.g. "1500000" for 1.5 of a 6-decimal token).',
    );
  }
  const amount = BigInt(text);
  if (amount > max) throw new Error(`Invalid ${field}: ${text} is too large.`);
  return amount;
}

/** A request TronGrid turned down for its rate limit (HTTP 429) is asked again this many times, after the suspension it names (at most this long). */
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_MAX_WAIT_S = 30;

/** How long a transfer created for co-signers can be signed and broadcast: 23 hours (the chain takes none that is older than 24). */
const MULTISIG_LIFETIME_MS = 23 * 60 * 60 * 1000;

/** What the chain charges for a change of an account's permissions: 100 TRX. */
const PERMISSION_UPDATE_FEE_SUN = 100_000_000n;

/** The most a token transfer or approval may burn in fees: 100 TRX. */
const TOKEN_FEE_LIMIT_SUN = 100_000_000;

/** What the multisig active permission may sign: the usual operations plus Stake 2.0 (contract types 54–59: freeze, unfreeze, withdraw, delegate…) — not a change of permissions. */
const ACTIVE_OPERATIONS = '7fff1fc0033ec00f000000000000000000000000000000000000000000000000';

/**
 * Make sure the transaction the node built is the one asked for, before it is
 * put to the wallet: its one contract, of the kind asked for, with the fields
 * asked for. The node is trusted to build it, and what the tool tells
 * afterwards is what was asked — so the two must be the same. (A node writes
 * the fields as they were sent, addresses in base58, and leaves out those at
 * their default: 0, false, BANDWIDTH.) The raw bytes that are signed are held
 * to this by the wallet, which refuses a transaction whose raw data does not
 * match what it shows.
 */
function assertBuilt(
  tx: any, kind: string, asked: Record<string, string | number | boolean | undefined>, permissionId?: number, feeLimit?: number, also: string[] = [],
): void {
  const contracts = tx?.raw_data?.contract;
  const contract = Array.isArray(contracts) && contracts.length === 1 ? contracts[0] : undefined;
  const value = contract?.parameter?.value ?? {};
  const plain = (field: string, v: unknown) => {
    if (v === undefined || v === null || v === false || v === 0 || v === '0' || v === '' || v === 'BANDWIDTH') return '';
    if (typeof v === 'string' && /^41[0-9a-fA-F]{40}$/.test(v) && field.endsWith('_address')) return hexToAddress(v);
    return field === 'data' ? String(v).toLowerCase() : String(v);
  };
  const differ = Object.keys(asked).filter((field) => plain(field, value[field]) !== plain(field, asked[field]));
  // Nothing else either: a field that was not asked for moves or binds
  // something more (a contract call that also sends a TRC10 token: call_token_value, token_id)
  differ.push(...Object.keys(value).filter((field) => !(field in asked) && !also.includes(field) && plain(field, value[field]) !== ''));
  if (contract?.type !== kind) differ.unshift(`its kind, ${contract?.type ?? 'none'} for ${kind}`);
  // (signed under the owner permission, 0, unless another was asked for)
  if (Number(contract?.Permission_id ?? 0) !== (permissionId ?? 0)) differ.push('Permission_id');
  // No memo either: none is ever asked for
  if (plain('memo', tx?.raw_data?.data) !== '') differ.push('data (a memo)');
  // The most a contract call may burn in fees: no more than was asked for
  if (feeLimit !== undefined && Number(tx?.raw_data?.fee_limit ?? 0) !== feeLimit) differ.push('fee_limit');
  if (differ.length > 0) {
    throw new Error(`The node built another transaction than the one asked for (${differ.join(', ')}): nothing was signed.`);
  }
}

/**
 * A route as told in a result: the tokens' symbols and the pools' versions,
 * as the quote service names them. Told after the swap was sent, this must
 * not fail on a quote that leaves them out: a swap told as failed would be
 * sent again.
 */
function routeNames(route: { tokens: string[]; symbols?: unknown; poolVersions?: unknown }): string {
  const names = Array.isArray(route.symbols) && route.symbols.length > 0 ? route.symbols : route.tokens;
  const versions = Array.isArray(route.poolVersions) ? route.poolVersions.join('+') : '';
  return `${names.join(' → ')}${versions ? ` via ${versions}` : ''}`;
}

/** ABI selector (first 4 bytes of the keccak-256 hash) of a function signature, as hex. */
function selector(signature: string): string {
  return bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8);
}

/** ABI-encode the `bytes[]` argument of `multicall(bytes[])`. */
function encodeBytesArray(items: string[]): string {
  const padded = items.map((hex) => hex.padEnd(Math.ceil(hex.length / 64) * 64, '0'));
  let offset = items.length * 32;
  const offsets = padded.map((hex) => {
    const at = offset;
    offset += 32 + hex.length / 2;
    return uint256Hex(at);
  });
  const tails = items.map((hex, i) => uint256Hex(hex.length / 2) + padded[i]);
  return uint256Hex(32) + uint256Hex(items.length) + offsets.join('') + tails.join('');
}

/** Fee tiers of SunSwap V3 pools (hundredths of a basis point). */
const V3_FEE_TIERS = [100, 500, 3000, 10000];

function assertPositiveInteger(field: string, value: unknown, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`Invalid ${field}: ${JSON.stringify(value)}. Must be a whole number between 1 and ${max}.`);
  }
}

/** Left-pad a hex string to the given byte-width (default 32 bytes = 64 hex chars). */
function padHex(hex: string, bytes = 32): string {
  const target = bytes * 2;
  if (hex.length > target) {
    throw new Error(`padHex: value too large (${hex.length} > ${target})`);
  }
  return hex.padStart(target, '0');
}

/** Encode a uint256 value as 32-byte hex (no 0x prefix). */
function uint256Hex(value: bigint | number | string): string {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else {
    n = BigInt(value);
  }
  return padHex(n.toString(16));
}

/**
 * Get the 20-byte (hex) address without TRON's 0x41 prefix.
 * Accepts either base58 or hex (with or without 41 prefix).
 */
/** Whether two addresses, base58 or hex, are the same account. */
function sameAccount(a: unknown, b: unknown): boolean {
  try {
    return typeof a === 'string' && typeof b === 'string' && to20ByteHex(a).toLowerCase() === to20ByteHex(b).toLowerCase();
  } catch {
    return false;
  }
}

function to20ByteHex(address: string): string {
  if (address.startsWith('T')) {
    // base58 → decode → strip 0x41 prefix
    const payload = base58CheckDecode(address);
    return bytesToHex(payload.slice(1));
  }
  // Hex address: strip leading '41' if present
  const lower = address.toLowerCase();
  if (lower.startsWith('41') && lower.length === 42) {
    return lower.slice(2);
  }
  return lower;
}

// ── On-chain capability class ──────────────────────────────

export class TronLinkOnChainCapability implements OnChainCapability {
  private config: OnChainConfig;
  private wallet: Wallet;
  private swapConstants: SwapNetworkConstants;
  private nodeNetworkCheck: Promise<void> | null = null;
  /** Transactions sent whose outcome was not known yet, by txID, with their expiration (ms). */
  private unsettled = new Map<string, Unsettled>();
  /** The transaction the node accepted last that was not seen in a block yet (see `awaitAccepted`). */
  private accepted?: { txId: string; expiration: number };
  /**
   * The accounts answers showed the client, in the order it read them, each
   * with the requests made by then (see `accountsShownBefore`).
   */
  private shown: Array<{ upTo: number; address: string; read: boolean }> = [];
  /** The value-moving call being executed, if any — they run one at a time (see `oneAtATime`). */
  private queue: Promise<unknown> = Promise.resolve();
  /** How many of those calls are running or waiting their turn. */
  private waiting = 0;
  /** The last refusal given once: the requests made before its answer are given it too (see `once`). */
  private toldOnce?: { upTo: number; message: string };
  /** Whether a token contract is a TRC721 one, by address (see `isNft`). */
  private nftContracts = new Map<string, boolean>();

  constructor(config: OnChainConfig) {
    this.config = config;
    this.wallet = config.wallet;
    this.swapConstants = getSwapConstants(config.tronGridUrl, config.network);
    if (config.sunswapRouter) assertTronAddress('TL_SUNSWAP_ROUTER', config.sunswapRouter);
    if (config.sunswapV3Router) assertTronAddress('TL_SUNSWAP_V3_ROUTER', config.sunswapV3Router);
    if (config.wtrxAddress) assertTronAddress('TL_WTRX_ADDRESS', config.wtrxAddress);
  }

  // ── Internal: HTTP helpers ──────────────────────────────

  /**
   * A request to TronGrid. A keyless TronGrid suspends a caller for a few
   * seconds after a burst of requests (one swap makes several): the request
   * was not taken, and is asked again once the suspension is over — unless
   * `retry` is off (a broadcast, whose outcome is looked up instead).
   */
  private async tronGridFetch(label: string, path: string, init: RequestInit, retry = true): Promise<Response> {
    const url = `${this.config.tronGridUrl}${path}`;
    for (let attempt = 1; ; attempt++) {
      const resp = await fetchWithTimeout(label, url, init);
      if (resp.ok) return resp;
      const text = await resp.text().catch(() => '');
      // (TronGrid also answers 403 or 503 for it, saying so in the body)
      const limited = resp.status === 429 || ([403, 503].includes(resp.status) && /suspended for|rate limit|frequency limit|too many requests/i.test(text));
      const suspended = limited && retry && attempt <= RATE_LIMIT_RETRIES && !isRequestCancelled();
      if (!suspended) throw new Error(`${label} → ${resp.status}: ${text || resp.statusText}`);
      // As long as the node says: in its answer, or its Retry-After header
      const header = resp.headers?.get?.('retry-after')?.trim() || '1';
      // (the header is a number of seconds, or the time to ask again at)
      const asked = Number(/suspended for (\d+)\s*s/i.exec(text)?.[1] ?? (/^\d+(\.\d+)?$/.test(header) ? header : Math.max(0, Math.ceil((Date.parse(header) - Date.now()) / 1000))));
      const seconds = Number.isFinite(asked) && asked >= 0 ? asked : 1;
      // A longer wait than this is not sat out (the call would outlast its client): asked again sooner, it would only fail again
      if (seconds > RATE_LIMIT_MAX_WAIT_S) throw new Error(`${label} → ${resp.status}: ${text || resp.statusText} (the node asks to wait ${seconds} s: try again after that)`);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 500));
      // (given up on meanwhile: not asked again for a client that is gone)
      if (isRequestCancelled()) throw new Error(`${label} → ${resp.status}: ${text || resp.statusText} (cancelled by the client while waiting to ask again)`);
    }
  }

  private async tronGridPost(
    path: string,
    body: Record<string, unknown>,
    options: { exactNumbers?: boolean } = {},
  ): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.config.tronGridApiKey) {
      headers['TRON-PRO-API-KEY'] = this.config.tronGridApiKey;
    }

    const resp = await this.tronGridFetch(`TronGrid POST ${path}`, path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, path !== '/wallet/broadcasttransaction');

    // Whole numbers too large for a JSON number are kept as their digits (a
    // TRC10 balance above 2^53 would lose its last ones)
    const data = options.exactNumbers ? parseExact(await resp.text()) : await resp.json();
    if (data === null || typeof data !== 'object') {
      throw new Error(`TronGrid POST ${path} returned no usable answer (${JSON.stringify(data)})`);
    }
    // A node reports a failed query with HTTP 200 and an "Error" field (a
    // gateway with {success: false, error}): read as an answer, it would pass
    // for "no such transaction" or a zero balance. None of these answers a list
    if (path.startsWith('/wallet/get')) {
      if ('Error' in data) throw new Error(`TronGrid POST ${path} failed: ${decodeNodeMessage(data.Error)}`);
      if (Array.isArray(data) || data.success === false || 'error' in data) {
        throw new Error(`TronGrid POST ${path} returned no usable answer (${JSON.stringify(data).slice(0, 200)})`);
      }
      // (a cache that mixes accounts up would show one's balance as another's — and a transfer checked against it)
      if (path === '/wallet/getaccount' && data.address !== undefined && !sameAccount(data.address, body.address)) {
        throw new Error(`TronGrid POST ${path} answered for another account (${String(data.address)}) than the one asked for (${String(body.address)}): nothing is told of it. Try again, or another node.`);
      }
    }
    return data;
  }

  private async tronGridGet(path: string): Promise<any> {
    const headers: Record<string, string> = {};
    if (this.config.tronGridApiKey) {
      headers['TRON-PRO-API-KEY'] = this.config.tronGridApiKey;
    }

    const resp = await this.tronGridFetch(`TronGrid GET ${path.split('?')[0]}`, path, { headers });

    const data = parseExact(await resp.text());
    // TronGrid's account API reports a failed query with HTTP 200 and
    // "success: false", and answers with a list ("data") even when it is
    // empty: an answer without one, read as an answer, would pass for an
    // account without tokens or history
    if (data === null || typeof data !== 'object' || data.success === false || !Array.isArray(data.data)) {
      throw new Error(`TronGrid GET ${path.split('?')[0]} failed: ${String(data?.error ?? data?.message ?? 'no usable answer (it has no "data" list)')}`);
    }
    return data;
  }

  /**
   * Sign a transaction and broadcast it.
   * Returns { success, txId }. `approval` marks a swap's token approval.
   */
  private async signAndBroadcast(
    unsignedTx: Record<string, unknown>,
    { approval = false, transfer }: { approval?: boolean; transfer?: ExpectedTransfer } = {},
  ): Promise<BroadcastOutcome> {
    await this.verifyNodeNetwork();
    // Checked as the node returned it: extending the expiration recomputes the txID
    assertTransactionId(unsignedTx);
    const tx = extendTransactionExpiration(unsignedTx, SIGNING_WINDOW_MS);
    const signedTx = await this.wallet.signTransaction(tx);
    const txId = (tx.txID as string) || '';
    // The client gave up while you were confirming: it would never see the result
    if (isRequestCancelled()) {
      throw new Error('The request was cancelled after you confirmed, so the transaction was not broadcast: nothing was sent.');
    }
    // The guard ran before the confirmation, which can take minutes: a transaction
    // whose result its cancelled client never saw may have been put back since
    // (one told as done does not hold up the next: see assertNoUnsettledTransactions)
    const [open] = [...this.unsettled].find(([, { told }]) => !told || told.failed) ?? [];
    if (open) {
      throw new Error(
        `Transaction ${open}, sent earlier, was left without a known outcome while this one waited for your confirmation, ` +
        'so this one was not broadcast: nothing was sent. Call again — the earlier transaction is checked first.',
      );
    }

    // Remembered until its outcome is known and returned: kept while it is
    // still open, or when the cancelled client never sees it
    // (see assertNoUnsettledTransactions).
    const raw = tx.raw_data as { expiration?: number; ref_block_bytes?: unknown; ref_block_hash?: unknown } | undefined;
    const entry: Unsettled = {
      expiration: raw?.expiration ?? Number.POSITIVE_INFINITY,
      approval,
      // (only a contract call can fail in a block: a TRX transfer there happened)
      contract: isContractCall(tx),
      transfer,
      ...(/^[0-9a-f]{4}$/i.test(String(raw?.ref_block_bytes)) && /^[0-9a-f]{16}$/i.test(String(raw?.ref_block_hash))
        ? { ref: { bytes: String(raw!.ref_block_bytes), hash: String(raw!.ref_block_hash) } }
        : {}),
    };
    this.unsettled.set(txId, entry);
    try {
      const outcome = await this.broadcast(tx, signedTx, txId);
      // A token transfer whose receipt records no tokens moving: refused by the
      // token, or the node's record of it comes a moment later. Neither a
      // failure (to be paid again) nor a success (a batch would go on): open
      if (transfer && outcome.status === 'confirmed' && tokensMoved(outcome.logs, transfer) === 0n) {
        throw new OutcomeUnknownError(
          `The outcome is unknown (its receipt records no transfer to ${transfer.to}: the token may have refused it, or the node's record may not be complete yet): ` +
          `transaction ${txId} is in a block. Check it by txID with chain_get_tx before retrying, to avoid sending twice; the next transaction checks it first.`,
        );
      }
      // Taken by the node, in no block yet: the balance still counts what it spends
      if (outcome.status === 'accepted') this.accepted = { txId, expiration: entry.expiration };
      if (outcome.status !== 'pending' && !isRequestCancelled()) {
        // Its outcome comes from a block not final yet — or from none yet, for one
        // the node took: that block may still be dropped, and the call run again
        // or the transaction expire. Kept until it is final, with what its reply
        // tells (a swap's approval is judged by the allowance)
        if (!approval) {
          this.unsettled.set(txId, { ...entry, told: { failed: false, moved: transfer && tokensMoved(outcome.logs, transfer) } });
        } else {
          this.unsettled.delete(txId);
        }
        // Cancelled before the result reaches the client (e.g. at a later
        // step of run_steps), the client never sees it either
        onRequestCancelled(() => this.unsettled.set(txId, entry));
      }
      return outcome;
    } catch (err) {
      if (err instanceof FailedInBlockError && !approval) {
        if (!isRequestCancelled()) this.unsettled.set(txId, { ...entry, told: { failed: true } });
        onRequestCancelled(() => this.unsettled.set(txId, entry));
        throw new OutcomeUnknownError(
          `${err.message} That block is not final yet, so this may still change: do not send it again yet. The next transaction ` +
          'checks it first, once it is final (about a minute after it landed), and tells its outcome if it changed; chain_get_tx tells it too.',
        );
      }
      // A swap's approval that failed in a block not final yet: nothing to retry
      // by hand, but the reply says no more than it knows
      if (err instanceof FailedInBlockError) {
        this.unsettled.delete(txId);
        throw new DidNotHappenError(`${err.message} That block is not final yet: should the approval go through after all, it allows ` +
          'this swap\'s amount only, and a retried swap finds it there.');
      }
      // Rejected by the node, or failed on-chain: it did not happen
      if (err instanceof DidNotHappenError) {
        this.unsettled.delete(txId);
        throw err;
      }
      if (err instanceof OutcomeUnknownError) throw err;
      // Anything else went wrong once it was sent: what the node did is not known
      throw new OutcomeUnknownError(
        `The outcome is unknown (its result could not be read: ${err instanceof Error ? err.message : String(err)}): transaction ${txId} was sent. ` +
        'Check it by txID before retrying, to avoid sending twice.',
      );
    }
  }

  private async broadcast(
    tx: Record<string, unknown>,
    signedTx: Record<string, unknown>,
    txId: string,
  ): Promise<BroadcastOutcome> {
    let result: any;
    try {
      result = await this.tronGridPost('/wallet/broadcasttransaction', signedTx);
    } catch (err) {
      // The request failed, but the node may still have received the signed
      // transaction — it stays valid until it expires. Reporting a plain
      // failure here invites a retry that sends the funds a second time.
      if (await this.isTransactionOnChain(txId, BROADCAST_LOOKUP_ATTEMPTS)) {
        return this.withExecutionResult(tx, txId);
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new OutcomeUnknownError(this.unknownOutcomeMessage(tx, txId, `broadcast request failed: ${detail}`));
    }

    if (result.result === true) {
      // (told by its own id — the hash of what was signed —, not by one the node names)
      return this.withExecutionResult(tx, txId);
    }

    // A rejection names its reason: one of java-tron's codes for a transaction
    // it did not take in. Any other answer — an empty body, a gateway's own code
    // or "Error" (an upstream that timed out) — tells nothing about what the node
    // did with the transaction. Neither does a duplicate: the node already holds
    // it, so give it time to land — and if it doesn't, the outcome is still open.
    const rejected = NOT_TAKEN_IN.has(result.code);
    const duplicate = result.code === 'DUP_TRANSACTION_ERROR';
    // java-tron answers these two also after it has taken the transaction in
    // (it could not pass it on to enough peers; something failed afterwards):
    // the node may still hold it, and it may yet land
    const kept = result.code === 'NOT_ENOUGH_EFFECTIVE_CONNECTION' || result.code === 'OTHER_ERROR';
    if (await this.isTransactionOnChain(txId, duplicate || kept || !rejected ? BROADCAST_LOOKUP_ATTEMPTS : 1)) {
      return this.withExecutionResult(tx, txId);
    }
    if (duplicate) {
      throw new OutcomeUnknownError(this.unknownOutcomeMessage(tx, txId, 'the node already holds it'));
    }
    if (kept) {
      throw new OutcomeUnknownError(this.unknownOutcomeMessage(tx, txId,
        `the node answered ${result.code}${result.message ? ` (${decodeNodeMessage(result.message)})` : ''}, which it also does after taking the transaction in`));
    }
    if (!rejected) {
      const said = result.code ?? result.Error;
      throw new OutcomeUnknownError(this.unknownOutcomeMessage(tx, txId, said === undefined
        ? 'the node\'s answer to the broadcast could not be read'
        : `the answer to the broadcast (${decodeNodeMessage(String(said))}${result.message ? `: ${decodeNodeMessage(result.message)}` : ''}) is not one of a node that refused it`));
    }

    // Decode hex error messages from TronGrid
    const errorMsg = decodeNodeMessage(result.message || result.code);
    throw new DidNotHappenError(`${String(errorMsg)} (transaction ${txId} was not broadcast)`);
  }

  /**
   * For a broadcast contract call, wait for its execution result: a call that
   * reverts or runs out of energy is still included in a block (and charged),
   * so "broadcast accepted" alone does not mean the transfer or swap happened.
   */
  private async withExecutionResult(tx: Record<string, unknown>, txId: string): Promise<BroadcastOutcome> {
    if (!isContractCall(tx)) return { success: true, txId, status: 'accepted' };

    for (let attempt = 1; attempt <= EXECUTION_LOOKUP_ATTEMPTS; attempt++) {
      let info: any;
      try {
        info = await this.tronGridPost('/wallet/gettransactioninfobyid', { value: txId });
      } catch {
        // node unreachable — try again
      }
      // (a receipt of another transaction is no answer about this one)
      if (sameId(info?.id, txId)) {
        // (an outcome that could not be read is not a success: looked for again)
        const known = await this.callFailure(info, txId).then((failure) => ({ failure }), () => undefined);
        if (known?.failure) {
          throw new FailedInBlockError(
            `Transaction ${txId} was included in block ${info.blockNumber} but its contract call failed ` +
            `(${describeExecutionFailure({ ...info, receipt: { ...info.receipt, result: known.failure } })}); the call was reverted and only the fee ` +
            `(${(info.fee ?? 0) / SUN_PER_TRX} TRX) was charged.`,
          );
        }
        if (known) return { success: true, txId, status: 'confirmed', logs: eventsOf(info) };
      }
      if (attempt < EXECUTION_LOOKUP_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, BROADCAST_LOOKUP_INTERVAL_MS));
      }
    }
    return { success: true, txId, status: 'pending' };
  }

  /**
   * How the contract call of a transaction in a block failed — undefined if
   * it did not. Judged as chain_get_tx does: by its receipt and by the
   * transaction itself, a failure in either is one. A receipt that leaves the
   * outcome out needs the transaction: if that cannot be read, this throws.
   */
  private async callFailure(info: any, txId: string, api: 'wallet' | 'walletsolidity' = 'wallet'): Promise<string | undefined> {
    const receipt = callOutcome(info.receipt?.result);
    if (receipt && receipt !== 'SUCCESS') return receipt;
    if (info.result === 'FAILED') return 'FAILED';
    const seen = await this.tronGridPost(`/${api}/gettransactionbyid`, { value: txId }).catch(() => undefined);
    const outcome = sameId(seen?.txID, txId) ? callOutcome(seen.ret?.[0]?.contractRet) : undefined;
    if (outcome && outcome !== 'SUCCESS') return outcome;
    if (!receipt && !outcome) throw new Error(`the receipt of ${txId} leaves out whether its contract call succeeded, and the transaction could not be read to know`);
    return undefined;
  }

  /**
   * Make sure TL_TRONGRID_URL serves the network this server is configured for.
   * TronLink is switched to the configured network and shows it while the
   * user confirms, but the transaction is built on — and only valid for —
   * the node's chain. A mismatch would let "Nile" be shown for a mainnet
   * transaction, so signing is refused until the configuration agrees.
   */
  private verifyNodeNetwork(): Promise<void> {
    if (!this.nodeNetworkCheck) {
      const expected = this.config.network ?? detectNetworkId(this.config.tronGridUrl);
      this.nodeNetworkCheck = this.tronGridPost('/wallet/getblockbynum', { num: 0 }).then((genesis) => {
        if (!/^[0-9a-f]{64}$/i.test(String(genesis?.blockID))) {
          throw new Error('Could not read the genesis block from TL_TRONGRID_URL to check its network; nothing was signed. Try again.');
        }
        const actual = Object.entries(GENESIS_BLOCK_IDS).find(([, id]) => id === genesis?.blockID)?.[0];
        if (actual !== expected) {
          throw new Error(
            `TL_TRONGRID_URL serves ${actual ? actual.slice('tron:'.length) : 'an unknown network'}, ` +
            `but this server is configured for ${expected.slice('tron:'.length)} and TronLink signs on that network. ` +
            'Refusing to sign — make TL_NETWORK and TL_TRONGRID_URL agree.',
          );
        }
      });
      // Asked again for the next transaction (those prepared side by side
      // share one answer): the address may be made to serve another chain
      // while this server runs, and a lookup that failed is to be retried
      const check = this.nodeNetworkCheck;
      const done = () => { if (this.nodeNetworkCheck === check) this.nodeNetworkCheck = null; };
      check.then(done, done);
    }
    return this.nodeNetworkCheck;
  }

  /** SunSwap is deployed on mainnet and Nile only; elsewhere the router addresses would be wrong. */
  private assertSwapNetwork(): void {
    const network = this.config.network ?? detectNetworkId(this.config.tronGridUrl);
    if (network !== 'tron:mainnet' && network !== 'tron:nile') {
      throw new Error(`Swaps are not available on ${network.slice('tron:'.length)}: SunSwap runs on mainnet and Nile only.`);
    }
  }

  /** Error text for a broadcast whose outcome cannot be established yet. */
  private unknownOutcomeMessage(tx: Record<string, unknown>, txId: string, reason: string): string {
    const expiration = (tx.raw_data as { expiration?: number } | undefined)?.expiration;
    return (
      `The outcome is unknown (${reason}): transaction ${txId} is not on-chain yet` +
      (expiration ? ` but stays valid until ${new Date(expiration).toISOString()}` : '') +
      '. Check it by txID before retrying, to avoid sending twice.'
    );
  }

  /** Look the transaction up on-chain, retrying a few times. Lookup errors count as "not found". */
  private async isTransactionOnChain(txId: string, attempts: number): Promise<boolean> {
    if (!txId) return false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const found = await this.tronGridPost('/wallet/gettransactionbyid', { value: txId });
        if (sameId(found?.txID, txId)) return true;
      } catch {
        // node unreachable — try again
      }
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, BROADCAST_LOOKUP_INTERVAL_MS));
      }
    }
    return false;
  }

  /**
   * Validate the caller's slippage tolerance (percent). Out-of-range values
   * are rejected rather than clamped: a tolerance near 100% sets the minimum
   * output to zero and removes the swap's price protection entirely.
   */
  private resolveSlippage(slippage: unknown): number {
    const max = this.config.maxSlippagePercent ?? DEFAULT_MAX_SLIPPAGE_PERCENT;
    // The default must not be looser than a lower configured maximum
    if (slippage === undefined || slippage === null) return Math.min(DEFAULT_SLIPPAGE_PERCENT, max);
    if (typeof slippage !== 'number' || !Number.isFinite(slippage) || slippage < MIN_SLIPPAGE_PERCENT || slippage > max) {
      throw new Error(
        `Invalid slippage: ${typeof slippage === 'number' ? slippage : JSON.stringify(slippage)}. ` +
        `Must be a percentage between ${MIN_SLIPPAGE_PERCENT} and ${max}.`,
      );
    }
    return slippage;
  }

  // ── 1. getAddress ───────────────────────────────────────

  async getAddress(): Promise<{ address: string; addressHex: string }> {
    return this.readSelected(async (address) => ({ address, addressHex: addressToHex(address) }));
  }

  // ── 2. getAccount ───────────────────────────────────────

  async getAccount(address?: string): Promise<ChainAccountInfo> {
    if (address !== undefined) assertTronAddress('address', address);
    if (!address) return this.readSelected((selected) => this.getAccount(selected));
    const addr = address;

    const [account, resources] = await Promise.all([
      this.tronGridPost('/wallet/getaccount', { address: addr, visible: true }, { exactNumbers: true }),
      this.tronGridPost('/wallet/getaccountresource', { address: addr, visible: true }),
    ]);

    // Empty response means unactivated account
    const isActivated = !!(account && account.address);
    // (above 2^53 SUN — some 9 billion TRX — a JSON number loses its last digits: kept as they were written)
    const exactSun = sunBalanceOf(account);
    const balanceSun = sunTold(exactSun);

    return {
      address: addr,
      balance_trx: sunToTrx(exactSun),
      balance_sun: balanceSun,
      bandwidth: {
        free_net_used: resources.freeNetUsed ?? 0,
        free_net_limit: resources.freeNetLimit ?? 0,
        net_used: resources.NetUsed ?? 0,
        net_limit: resources.NetLimit ?? 0,
      },
      energy: {
        energy_used: resources.EnergyUsed ?? 0,
        energy_limit: resources.EnergyLimit ?? 0,
      },
      permissions: {
        owner: account.owner_permission ?? null,
        active: account.active_permission ?? null,
      },
      is_activated: isActivated,
    };
  }

  // ── 3. getTokens ────────────────────────────────────────

  async getTokens(address?: string): Promise<ChainTokensInfo> {
    if (address !== undefined) assertTronAddress('address', address);
    if (!address) return this.readSelected((selected) => this.getTokens(selected));
    const addr = address;

    const [v1Data, account] = await Promise.all([
      this.tronGridGet(`/v1/accounts/${addr}`),
      this.tronGridPost('/wallet/getaccount', { address: addr, visible: true }, { exactNumbers: true }),
    ]);

    // (an answer for another account is no answer about this one: getaccount's is checked likewise)
    const listed = v1Data.data[0];
    if (listed && !sameAccount(listed.address, addr)) {
      throw new Error(`TronGrid answered for another account (${String(listed.address)}) than the one asked for (${addr}): its tokens are not told. Try again.`);
    }

    // TRC20 tokens from the v1 API
    const trc20: ChainTokensInfo['trc20'] = [];
    const trc20Array = listed?.trc20 ?? [];

    // Collect all contract addresses and balances first
    const trc20Raw: Array<{ contractAddr: string; balance: string }> = [];
    for (const entry of trc20Array) {
      for (const [contractAddr, balance] of Object.entries(entry)) {
        trc20Raw.push({ contractAddr, balance: String(balance) });
      }
    }

    // Query symbol/name/decimals one token at a time — an account can hold
    // many (airdropped) tokens, and a burst of calls gets rate-limited
    let unknown = 0;
    for (const { contractAddr, balance } of trc20Raw) {
      // (a client that gave up is not asked for the rest of its tokens: three lookups each)
      if (isRequestCancelled()) throw new Error('Cancelled by the client');
      const meta = await this.queryTrc20Metadata(contractAddr, addr);
      if (meta.decimals === null) unknown++;
      trc20.push({
        contract_address: contractAddr,
        symbol: meta.symbol,
        name: meta.name,
        balance,
        // null, not 0: a guessed 0 would misread the balance by many orders of magnitude
        decimals: meta.decimals as number,
        ...(meta.decimals === null ? { metadata_unavailable: true } : {}),
      });
    }

    // TRC10 tokens from account.assetV2
    const trc10: ChainTokensInfo['trc10'] = [];
    const assetV2 = account.assetV2 ?? [];
    for (const asset of assetV2) {
      trc10.push({ token_id: asset.key, name: asset.key, balance: String(asset.value) });
    }

    return {
      address: addr,
      trc10,
      trc20,
      ...(unknown > 0
        ? {
          note: `The decimals of ${unknown} token(s) could not be read (metadata_unavailable). Their balance is in ` +
            'the smallest unit; query again before converting it.',
        }
        : {}),
    };
  }

  /**
   * Query TRC20 token metadata (symbol, name, decimals) via constant contract calls.
   */
  private async queryTrc20Metadata(
    contractAddress: string,
    callerAddress: string,
  ): Promise<{ symbol: string; name: string; decimals: number | null }> {
    const callConstant = async (functionSelector: string): Promise<string> => {
      try {
        const result = await this.tronGridPost('/wallet/triggerconstantcontract', {
          owner_address: callerAddress,
          contract_address: contractAddress,
          function_selector: functionSelector,
          parameter: '',
          visible: true,
        });
        return constantValue(result) ?? '';
      } catch {
        return '';
      }
    };

    const [symbolHex, nameHex, decimalsHex] = await Promise.all([
      callConstant('symbol()'),
      callConstant('name()'),
      callConstant('decimals()'),
    ]);

    return {
      symbol: decodeAbiString(symbolHex),
      name: decodeAbiString(nameHex),
      decimals: /^[0-9a-fA-F]+$/.test(decimalsHex) ? Number(BigInt('0x' + decimalsHex.slice(-64))) : null,
    };
  }

  // ── 4. send ─────────────────────────────────────────────

  async send(params: ChainSendParams): Promise<ChainTxResult> {
    const tokenType = (params.token_type || 'TRX').toUpperCase();
    assertTronAddress('to', params.to);
    // Refused rather than dropped: a recipient that identifies payments by memo would not credit this one
    if (params.memo) {
      throw new Error('memo is not supported yet: the transfer was not sent. Send it without a memo.');
    }
    // token_type left out would send TRX: "1000000" meant as 1 USDT would be a million TRX
    if (tokenType === 'TRX' && (params.contract_address || params.token_id)) {
      throw new Error(
        'contract_address / token_id given without token_type: nothing was sent. ' +
        'Set token_type to "TRC20" (with contract_address) or "TRC10" (with token_id), or leave them out to send TRX.',
      );
    }
    // What is asked is checked before the wallet is: a call that cannot be
    // made does not connect to TronLink, nor wait for an earlier transaction
    let transfer: (owner: string) => Promise<ChainTxResult>;
    if (tokenType === 'TRX') {
      const amountSun = parseTrxAmount('amount', params.amount);
      transfer = async (owner) => {
        await this.assertBalance(owner, undefined, BigInt(amountSun));
        return this.sendTrx(owner, params.to, amountSun, params.amount);
      };
    } else if (tokenType === 'TRC10') {
      if (!params.token_id || !/^\d+$/.test(String(params.token_id))) {
        throw new Error('token_id is required for TRC10 transfers (the numeric token ID)');
      }
      // TRC10 amounts travel as a JSON number
      const amount = parseTokenAmount('amount', params.amount, BigInt(Number.MAX_SAFE_INTEGER));
      transfer = (owner) => this.sendTrc10(owner, params.to, amount, String(params.token_id));
    } else if (tokenType === 'TRC20') {
      const token = params.contract_address;
      if (!token) {
        throw new Error('contract_address is required for TRC20 transfers');
      }
      assertTronAddress('contract_address', token);
      const amount = parseTokenAmount('amount', params.amount);
      transfer = async (owner) => {
        await this.assertBalance(owner, token, amount);
        return this.sendTrc20(owner, params.to, amount, token);
      };
    } else {
      throw new Error(`Unsupported token_type: ${tokenType}`);
    }
    const owner = await this.accountToActFor();
    return this.oneAtATime(owner, async () => {
      await this.assertNoUnsettledTransactions();
      return transfer(owner);
    });
  }

  private async sendTrx(owner: string, to: string, amountSun: number, amount: string | number): Promise<ChainTxResult> {

    const unsignedTx = await this.tronGridPost('/wallet/createtransaction', {
      owner_address: owner,
      to_address: to,
      amount: amountSun,
      visible: true,
    });

    if (unsignedTx.Error) {
      throw new Error(String(unsignedTx.Error));
    }
    assertBuilt(unsignedTx, 'TransferContract', { owner_address: owner, to_address: to, amount: amountSun });

    const result = await this.signAndBroadcast(unsignedTx);
    return {
      success: result.success,
      tx_id: result.txId,
      message: `Sent ${amount} TRX to ${to}, from account ${owner}`,
    };
  }

  private async sendTrc10(
    owner: string,
    to: string,
    amount: bigint,
    tokenId: string,
  ): Promise<ChainTxResult> {
    const unsignedTx = await this.tronGridPost('/wallet/transferasset', {
      owner_address: owner,
      to_address: to,
      asset_name: tokenId,
      amount: Number(amount),
      visible: true,
    });

    if (unsignedTx.Error) {
      throw new Error(String(unsignedTx.Error));
    }
    assertBuilt(unsignedTx, 'TransferAssetContract', { owner_address: owner, to_address: to, amount: Number(amount) }, undefined, undefined, ['asset_name']);
    // The token's id, which a node may write as text or as the bytes of that text
    const builtAsset = String(unsignedTx.raw_data.contract[0].parameter.value.asset_name ?? '');
    if (builtAsset !== tokenId && builtAsset.toLowerCase() !== bytesToHex(utf8ToBytes(tokenId))) {
      throw new Error('The node built another transaction than the one asked for (asset_name): nothing was signed.');
    }

    const result = await this.signAndBroadcast(unsignedTx);
    return {
      success: result.success,
      tx_id: result.txId,
      message: `Sent ${amount} TRC10(${tokenId}) to ${to}, from account ${owner}`,
    };
  }

  private async sendTrc20(
    owner: string,
    to: string,
    amount: bigint,
    contractAddress: string,
  ): Promise<ChainTxResult & { status: BroadcastStatus }> {
    // Encode parameter for transfer(address,uint256):
    //   20-byte address left-padded to 32 bytes + uint256 amount
    const toHex20 = to20ByteHex(to);
    const parameter = padHex(toHex20, 32) + uint256Hex(amount);

    const triggerResult = await this.tronGridPost('/wallet/triggersmartcontract', {
      owner_address: owner,
      contract_address: contractAddress,
      function_selector: 'transfer(address,uint256)',
      parameter,
      fee_limit: TOKEN_FEE_LIMIT_SUN,
      call_value: 0,
      visible: true,
    });

    if (triggerResult.result?.code) {
      const msg = triggerResult.result.message
        ? decodeNodeMessage(triggerResult.result.message)
        : 'triggersmartcontract failed';
      throw new Error(msg);
    }

    const unsignedTx = triggerResult.transaction;
    if (!unsignedTx) {
      throw new Error('No transaction returned from triggersmartcontract');
    }
    assertBuilt(unsignedTx, 'TriggerSmartContract', {
      owner_address: owner, contract_address: contractAddress, data: selector('transfer(address,uint256)') + parameter, call_value: 0,
    }, undefined, TOKEN_FEE_LIMIT_SUN);

    const transfer = { token: contractAddress, from: owner, to };
    const result = await this.signAndBroadcast(unsignedTx, { transfer });
    const received = result.status === 'confirmed' ? tokensMoved(result.logs, transfer) : amount;
    // A token that keeps a fee moves less to the recipient than was sent (one
    // that moved none is not told as sent: see `signAndBroadcast`), and a
    // record not complete yet shows less than moved
    const receivedNote = received === amount ? '' : `; its receipt records ${received} received so far (check it by txID with chain_get_tx)`;
    return {
      success: result.success,
      tx_id: result.txId,
      // "pending": broadcast, but not known yet to have executed — nor that anything was received
      status: result.status,
      message: result.status === 'pending'
        ? `Broadcast a transfer of ${amount} TRC20(${contractAddress}) to ${to}, from account ${owner}${pendingNote(result)}`
        : `Sent ${amount} TRC20(${contractAddress}) to ${to}, from account ${owner}${receivedNote}. Its block is not final yet ` +
          '(about a minute): should its outcome change, a later transaction tells it, and so does chain_get_tx',
    };
  }

  // ── 5. getTransaction ──────────────────────────────────

  async getTransaction(txId: string): Promise<ChainTransactionInfo & { found: boolean; final?: boolean; note?: string; token_transfer?: Record<string, string> }> {
    // The node answers a malformed id like one it has never seen: that must not read as "not on-chain"
    if (!/^[0-9a-fA-F]{64}$/.test(txId)) {
      throw new Error(`Invalid tx_id: ${JSON.stringify(txId)} is not a transaction hash (64 hex characters).`);
    }
    // Each lookup on its own: one that fails does not take away what another tells
    const lookUp = (api: 'wallet' | 'walletsolidity', what: 'gettransactionbyid' | 'gettransactioninfobyid') =>
      this.tronGridPost(`/${api}/${what}`, { value: txId }, { exactNumbers: true }).then((answer) => {
        // An answer about another transaction is no answer about this one
        const id = what === 'gettransactionbyid' ? answer?.txID : answer?.id;
        if (id !== undefined && String(id).toLowerCase() !== txId.toLowerCase()) {
          throw new Error(`The node answered with another ${what === 'gettransactionbyid' ? 'transaction' : 'transaction info'} (${String(id)}) than the one asked for (${txId}): nothing is told of it. Try again, or another node.`);
        }
        // (an error the node answers with HTTP 200, say: no "none" either)
        if (id === undefined && !knowsNone(answer)) {
          throw new Error(`The node gave neither ${txId} nor said it has none (${JSON.stringify(answer).slice(0, 100)}): nothing is told of it. Try again, or another node.`);
        }
        return answer;
      }).catch((err: Error) => err);
    const answers = await Promise.all([
      lookUp('wallet', 'gettransactionbyid'), lookUp('wallet', 'gettransactioninfobyid'),
      lookUp('walletsolidity', 'gettransactionbyid'), lookUp('walletsolidity', 'gettransactioninfobyid'),
    ]);
    const [liveTx, liveInfo, finalTx, finalInfo] = answers.map((answer, i) => (answer instanceof Error || !(i % 2 ? answer?.id : answer?.txID) ? undefined : answer));
    // Told as the record of final blocks has it, once it has it: what the
    // latest blocks hold may still be dropped, or be read from a node behind
    // or on another fork. Its raw data is the same wherever read (its id is
    // the hash of it); what it did is told by the final record alone
    const isFinal = !!(finalTx || finalInfo);
    const tx = finalTx ?? liveTx;
    const txInfo = isFinal ? finalInfo : liveInfo;
    const ret = isFinal ? finalTx : liveTx;
    // All lookups answer {} for a transaction that is not on-chain
    if (!tx && !txInfo) {
      const failed = answers.find((answer) => answer instanceof Error);
      if (failed) throw failed;
      if (!answers.every(knowsNone)) {
        throw new Error(`The node gave neither ${txId} nor said it has none (${JSON.stringify(answers[0]).slice(0, 100)}, ${JSON.stringify(answers[1]).slice(0, 100)}): nothing is told of it. Try again, or another node.`);
      }
      return {
        tx_id: txId,
        found: false,
        note: 'Not on-chain (yet). A transaction that was broadcast may still land until it expires: ' +
          'do not send it again before then.',
      };
    }

    const contract = tx?.raw_data?.contract?.[0];
    // (a failure, wherever the record tells it: the outcome of the call, its receipt, the result of the whole)
    const outcomes = [callOutcome(ret?.ret?.[0]?.contractRet), callOutcome(txInfo?.receipt?.result)];
    const result = outcomes.find((outcome) => outcome && outcome !== 'SUCCESS') ??
      (txInfo?.result === 'FAILED' ? 'FAILED' : outcomes[0] ?? outcomes[1]);
    const called = contract?.type === 'TriggerSmartContract';
    // A contract call whose outcome neither record tells yet has not succeeded (nor failed) as far as is known;
    // one in a final block whose final receipt cannot be read yet has moved nothing as far as is known
    const tokenTransfer = !result && called
      ? { note: 'The outcome of its contract call is not recorded yet: ask again before counting on it or sending it again.' }
      : await this.tokenTransferOf(contract, txInfo, !result || result === 'SUCCESS', isFinal);
    if (called && isFinal && !txInfo && result === 'SUCCESS') {
      const unread = 'It is in a final block, but its final receipt cannot be read yet: what it moved is not known. ' +
        'Ask again before counting on it or sending it again.';
      tokenTransfer.note = tokenTransfer.note ? `${tokenTransfer.note} ${unread}` : unread;
    }
    const finalUnread = answers.slice(2).some((answer) => answer instanceof Error);
    const notFinal = finalUnread
      ? 'The record of final blocks could not be read: what this tells is that of the latest blocks, and may still change.'
      : 'Its block is not final yet: what this tells may still change.';
    return {
      tx_id: txId,
      found: true,
      final: isFinal,
      block_number: txInfo?.blockNumber,
      timestamp: txInfo?.blockTimeStamp,
      contract_type: contract?.type,
      result,
      fee: txInfo?.fee,
      ...tokenTransfer,
      ...(isFinal ? {} : { note: tokenTransfer.note ? `${tokenTransfer.note} ${notFinal}` : notFinal }),
      // (what the transaction did as the record told above: a body read from the latest blocks, with what they tell of it left out)
      raw: { ...tx, ret: ret?.ret, info: txInfo },
    };
  }

  /**
   * Whether `token` is a TRC721 contract, as it says through supportsInterface:
   * what its transfers carry is an item's id, not an amount. TronGrid lists
   * them as TRC20 transfers, and transferFrom() is called alike. Undefined
   * when the node could not be asked (an error, a rate limit): not kept, so
   * that the next call asks again.
   */
  private async isNft(token: string, caller: string): Promise<boolean | undefined> {
    let nft = this.nftContracts.get(token);
    if (nft === undefined) {
      const result = await this.tronGridPost('/wallet/triggerconstantcontract', {
        owner_address: caller,
        contract_address: token,
        function_selector: 'supportsInterface(bytes4)',
        parameter: '80ac58cd'.padEnd(64, '0'), // ERC-721's interface id
        visible: true,
      }).catch(() => undefined);
      // The node ran the call (result.result true) even when the contract
      // reverts, as one without supportsInterface does: that is an answer
      if (result?.result?.result !== true) return undefined;
      const value = constantValue(result);
      // (a call that ran out of time or energy, or failed with no word of why, says nothing of the contract)
      // Only a revert is the contract's own "no", as one without supportsInterface gives
      const reverted = result.transaction?.ret?.[0]?.contractRet === 'REVERT' || /revert/i.test(decodeNodeMessage(result.result.message));
      if (value === undefined && !reverted) return undefined;
      nft = value !== undefined && BigInt('0x' + value) === 1n;
      this.nftContracts.set(token, nft);
    }
    return nft;
  }

  /**
   * For a TRC20 transfer() or transferFrom(), what the recipient received: a
   * call that succeeds does not mean the token moved (see tokensMoved). For a
   * TRC721 transferFrom(), which item, and whether it moved.
   */
  private async tokenTransferOf(contract: any, txInfo: any, succeeded: boolean, final = false): Promise<{ token_transfer?: Record<string, string>; note?: string }> {
    const value = contract?.parameter?.value;
    const data = String(value?.data ?? '');
    const hexAddress = /^41[0-9a-f]{40}$/i;
    if (contract?.type !== 'TriggerSmartContract' || !hexAddress.test(String(value.contract_address)) ||
      !hexAddress.test(String(value.owner_address))) return {};
    // transfer(to, amount) moves the caller's tokens; transferFrom(from, to, amount) another account's
    const word = (n: number) => data.slice(8 + 64 * n, 8 + 64 * (n + 1));
    const fromCaller = /^a9059cbb[0-9a-f]{128}/i.test(data);
    if (!fromCaller && !/^23b872dd[0-9a-f]{192}/i.test(data)) return {};
    const args = fromCaller ? ['41' + value.owner_address.slice(2), word(0), word(1)] : [word(0), word(1), word(2)];
    const transfer = {
      token: hexToAddress(value.contract_address),
      from: hexToAddress('41' + args[0].slice(-40)),
      to: hexToAddress('41' + args[1].slice(-40)),
    };
    const amount = BigInt('0x' + args[2]);
    const logs: any[] = eventsOf(txInfo);
    const tokenTransfers = logs.filter((log) => log.address?.slice(-40).toLowerCase() === to20ByteHex(transfer.token) && log.topics?.[0]?.toLowerCase() === TRANSFER_EVENT);
    // A TRC721 Transfer event carries the item's id as a fourth topic; some
    // TRC721 contracts do not answer supportsInterface
    const nft = !fromCaller && (tokenTransfers.some((log) => log.topics.length === 4) || (await this.isNft(transfer.token, transfer.from)));
    if (nft) {
      const item = { ...transfer, token_id: String(amount) };
      if (!txInfo?.id) return { token_transfer: item };
      const moved = tokenTransfers.some((log) => log.topics.length === 4 && log.topics[1]?.slice(-40).toLowerCase() === to20ByteHex(transfer.from) &&
        log.topics[2]?.slice(-40).toLowerCase() === to20ByteHex(transfer.to) && /^[0-9a-f]{64}$/i.test(log.topics[3]) && BigInt('0x' + log.topics[3]) === amount);
      return {
        token_transfer: { ...item, transferred: String(moved) },
        ...(!succeeded || moved ? {} : {
          note: final
            ? `The call succeeded, but its final receipt records no transfer of item ${amount} to ${transfer.to}: the token did not move it.`
            : `The call succeeded, but this receipt records no transfer of item ${amount} to ${transfer.to}: the token may have refused it, or the node's record may not be complete yet. Ask again before sending it again.`,
        }),
      };
    }
    const unchecked = nft === undefined
      ? { note: `Could not check whether ${transfer.token} is an NFT: "amount" may be an item id. Ask again to know.` }
      : {};
    if (!txInfo?.id) return { token_transfer: { ...transfer, amount: String(amount) }, ...unchecked };
    const received = tokensMoved(logs, transfer);
    return {
      token_transfer: { ...transfer, amount: String(amount), received: String(received) },
      ...(!succeeded || received === amount ? unchecked : {
        note: received > amount
          ? `The recipient received ${received}, more than the ${amount} sent: the token added the rest.`
          : final
            ? received === 0n
              ? `The call succeeded, but its final receipt records no transfer to ${transfer.to}: the token did not move it.`
              : `Its final receipt records ${received} of the ${amount} sent reaching the recipient: the token kept the rest.`
            : received === 0n
              ? `The call succeeded, but this receipt records no transfer to ${transfer.to}: the token may have refused it, or the node's record may not be complete yet. Ask again before sending it again.`
              : `This receipt records ${received} of the ${amount} sent reaching the recipient: a token that takes a fee keeps the rest, ` +
                'but the node\'s record may also not be complete yet. Ask again before counting on the difference.',
      }),
    };
  }

  /** The latest block's time (ms): the chain's "now" — or, of `walletsolidity`, that of the latest final block. */
  private async latestBlockTime(api: 'wallet' | 'walletsolidity' = 'wallet'): Promise<number> {
    return (await this.latestBlockHeader(api)).timestamp;
  }

  /** The number and time of the latest block — or, of `walletsolidity`, of the latest final block. */
  private async latestBlockHeader(api: 'wallet' | 'walletsolidity'): Promise<{ number: number; timestamp: number }> {
    const headerOf = (block: any) => block?.block_header?.raw_data ?? {};
    // The header alone; a node without that call gives the whole block
    let header = headerOf(await this.tronGridPost(`/${api}/getblock`, { detail: false }).catch(() => undefined));
    if (!(Number(header.timestamp) > 0)) header = headerOf(await this.tronGridPost(`/${api}/getnowblock`, {}));
    if (!(Number(header.timestamp) > 0)) throw new Error('Could not read the latest block\'s time from the node: nothing was done');
    return { number: Number(header.number), timestamp: Number(header.timestamp) };
  }

  // ── 6. getHistory ──────────────────────────────────────

  async getHistory(params: ChainHistoryParams): Promise<ChainTransactionList & { trc20_transfers: unknown[] }> {
    if (params.address !== undefined) assertTronAddress('address', params.address);
    if (!params.address) return this.readSelected((address) => this.getHistory({ ...params, address }));
    const addr = params.address;
    const limit = params.limit ?? 20;
    assertPositiveInteger('limit', limit, 200);

    // TronGrid lists TRC20 transfers apart from the account's transactions, each
    // list with its own cursor; the fingerprint returned carries both
    // (null: that list has no more pages). A plain TronGrid fingerprint pages
    // the transactions only.
    // It also names the account it pages: TronGrid's cursor, given for another
    // account, gives that one's first page
    let cursors: { tx: string | null; trc20: string | null; address?: string } = { tx: null, trc20: null };
    if (params.fingerprint?.startsWith(HISTORY_CURSOR)) {
      try {
        cursors = JSON.parse(Buffer.from(params.fingerprint.slice(HISTORY_CURSOR.length), 'base64url').toString('utf8'));
        const valid = (cursor: unknown) => cursor === null || (typeof cursor === 'string' && cursor !== '');
        if (!valid(cursors?.tx) || !valid(cursors?.trc20)) throw new Error('not a cursor');
      } catch {
        throw new Error(`Invalid fingerprint: ${JSON.stringify(params.fingerprint)} is not one this tool returned.`);
      }
      // (one of a version before it named the account: which account it pages is not known)
      if (typeof cursors.address !== 'string') {
        throw new Error('This fingerprint was returned by an earlier version of this server and no longer pages: ask again without a fingerprint, from the first page.');
      }
      if (!sameAccount(cursors.address, addr)) {
        throw new Error(
          `This fingerprint pages the history of ${cursors.address}, not of ${addr}: ` +
          'its next page was not read. Ask without a fingerprint for the first page of this account.',
        );
      }
    } else if (params.fingerprint) {
      cursors = { tx: params.fingerprint, trc20: null };
    }
    const firstPage = !params.fingerprint;

    const page = async (path: string, cursor: string | null) => {
      if (!firstPage && cursor === null) return { items: [], next: null };
      const query = [`limit=${limit}`];
      if (cursor) query.push(`fingerprint=${encodeURIComponent(cursor)}`);
      if (params.only_to) query.push('only_to=true');
      if (params.only_from) query.push('only_from=true');
      const data = await this.tronGridGet(`/v1/accounts/${addr}/${path}?${query.join('&')}`);
      return { items: data.data, next: (data.meta?.fingerprint as string | undefined) ?? null };
    };
    const [transactions, trc20] = await Promise.all([page('transactions', cursors.tx), page('transactions/trc20', cursors.trc20)]);
    // The list also holds approvals, which move no tokens, and TRC721
    // transfers, whose "value" is the item's id: given as token_id instead
    const transfers = trc20.items.filter((item: { type?: string }) => item.type !== 'Approval');
    const nfts = new Map<string, boolean | undefined>();
    for (const token of new Set<string>(transfers.map((item: any) => item.token_info?.address).filter(Boolean))) {
      if (isRequestCancelled()) throw new Error('Cancelled by the client');
      nfts.set(token, await this.isNft(token, addr)); // one at a time: a keyless TronGrid's rate limit
    }

    const next = { tx: transactions.next, trc20: trc20.next, address: addr };
    return {
      address: addr,
      transactions: transactions.items,
      trc20_transfers: transfers.map((item: any) => {
        const nft = nfts.get(item.token_info?.address);
        if (nft === undefined && item.token_info?.address) {
          return { ...item, note: 'Could not check whether this token is an NFT: "value" may be an item id rather than an amount. Ask again to know' };
        }
        if (!nft) return item;
        const { value, ...rest } = item;
        return { ...rest, token_id: value };
      }),
      fingerprint: next.tx === null && next.trc20 === null
        ? undefined
        : HISTORY_CURSOR + Buffer.from(JSON.stringify(next)).toString('base64url'),
    };
  }

  // ── 7. stake ───────────────────────────────────────────

  async stake(params: ChainStakeParams): Promise<ChainTxResult> {
    const amountSun = parseTrxAmount('amount_trx', params.amount_trx);
    const owner = await this.accountToActFor();
    const resource = params.resource || 'BANDWIDTH';
    return this.oneAtATime(owner, () => this.runStake(params, amountSun, owner, resource));
  }

  private async runStake(params: ChainStakeParams, amountSun: number, owner: string, resource: string): Promise<ChainTxResult> {
    await this.assertNoUnsettledTransactions();

    let unsignedTx: Record<string, unknown>;

    if (params.action === 'freeze') {
      unsignedTx = await this.tronGridPost('/wallet/freezebalancev2', {
        owner_address: owner,
        frozen_balance: amountSun,
        resource,
        visible: true,
      });
    } else if (params.action === 'unfreeze') {
      unsignedTx = await this.tronGridPost('/wallet/unfreezebalancev2', {
        owner_address: owner,
        unfreeze_balance: amountSun,
        resource,
        visible: true,
      });
    } else {
      throw new Error(`Invalid stake action: ${params.action}`);
    }

    if (unsignedTx.Error) {
      throw new Error(String(unsignedTx.Error));
    }
    assertBuilt(unsignedTx, params.action === 'freeze' ? 'FreezeBalanceV2Contract' : 'UnfreezeBalanceV2Contract', {
      owner_address: owner, [params.action === 'freeze' ? 'frozen_balance' : 'unfreeze_balance']: amountSun, resource,
    });

    const result = await this.signAndBroadcast(unsignedTx);
    return {
      success: result.success,
      tx_id: result.txId,
      message: `${params.action} ${params.amount_trx} TRX for ${resource}, account ${owner}`,
    };
  }

  // ── 8. resource ────────────────────────────────────────

  async resource(params: ChainResourceParams): Promise<ChainResourceResult> {
    let amountSun = 0;
    if (params.action !== 'query') {
      if (!params.receiver) {
        throw new Error('receiver is required for delegate/undelegate');
      }
      assertTronAddress('receiver', params.receiver);
      if (params.amount_trx === undefined) {
        throw new Error('amount_trx is required for delegate/undelegate');
      }
      amountSun = parseTrxAmount('amount_trx', params.amount_trx);
    }
    const owner = params.action === 'query' ? await this.wallet.getAddress() : await this.accountToActFor();
    const resource = params.resource || 'BANDWIDTH';

    if (params.action === 'query') {
      // getdelegatedresourcev2 only answers for one from → to pair, so list
      // the receivers first and query each of them — one at a time, which
      // stays within a keyless TronGrid's rate limit.
      const index = await this.tronGridPost('/wallet/getdelegatedresourceaccountindexv2', {
        value: owner,
        visible: true,
      });
      const receivers: string[] = index.toAccounts ?? [];
      const pairs = [];
      for (const to of receivers) {
        if (isRequestCancelled()) throw new Error('Cancelled by the client');
        pairs.push(await this.tronGridPost('/wallet/getdelegatedresourcev2', {
          fromAddress: owner,
          toAddress: to,
          visible: true,
        }, { exactNumbers: true }));
      }
      let delegations = pairs.flatMap((pair) => pair.delegatedResource ?? []);
      if (params.resource) {
        const field = params.resource === 'ENERGY' ? 'frozen_balance_for_energy' : 'frozen_balance_for_bandwidth';
        delegations = delegations.filter((d: Record<string, number>) => (d[field] ?? 0) > 0);
      }
      this.show(owner, true);
      return {
        success: true,
        delegations,
        message: `Queried delegations for ${owner}`,
      };
    }
    return this.oneAtATime(owner, () => this.runResource(params, amountSun, owner, resource));
  }

  private async runResource(params: ChainResourceParams, amountSun: number, owner: string, resource: string): Promise<ChainResourceResult> {
    await this.assertNoUnsettledTransactions();

    let unsignedTx: Record<string, unknown>;

    if (params.action === 'delegate') {
      const body: Record<string, unknown> = {
        owner_address: owner,
        receiver_address: params.receiver,
        balance: amountSun,
        resource,
        lock: params.lock ?? false,
        visible: true,
      };
      unsignedTx = await this.tronGridPost('/wallet/delegateresource', body);
    } else if (params.action === 'undelegate') {
      unsignedTx = await this.tronGridPost('/wallet/undelegateresource', {
        owner_address: owner,
        receiver_address: params.receiver,
        balance: amountSun,
        resource,
        visible: true,
      });
    } else {
      throw new Error(`Invalid resource action: ${params.action}`);
    }

    if (unsignedTx.Error) {
      throw new Error(String(unsignedTx.Error));
    }
    assertBuilt(unsignedTx, params.action === 'delegate' ? 'DelegateResourceContract' : 'UnDelegateResourceContract', {
      owner_address: owner, receiver_address: params.receiver, balance: amountSun, resource,
      ...(params.action === 'delegate' ? { lock: params.lock ?? false } : {}),
    });

    const result = await this.signAndBroadcast(unsignedTx);
    return {
      success: result.success,
      tx_id: result.txId,
      message: `${params.action} ${params.amount_trx} TRX ${resource} ${params.action === 'undelegate' ? 'from' : 'to'} ${params.receiver}, account ${owner}`,
    };
  }

  // ── 9. swap (Router API + V2 fallback) ─────────────────

  async swap(params: ChainSwapParams): Promise<ChainSwapResult> {
    if (params.action !== 'execute') return this.runSwap(params);
    this.checkSwap(params);
    const owner = await this.accountToActFor();
    return this.oneAtATime(owner, async () => {
      await this.assertNoUnsettledTransactions(); // before the quote is asked for
      return this.runSwap(params, owner);
    });
  }

  /**
   * Run a value-moving call after any that is already under way, from its
   * check for unsettled transactions to its outcome. Confirming in TronLink
   * can take minutes; a second call running alongside would have checked the
   * balance, the allowance and the earlier transactions before the first one
   * changed them — two swaps could each approve and one use up the other's
   * allowance, two transfers could both be sent on a balance that covers one.
   */
  private oneAtATime<T>(owner: string, call: () => Promise<T>): Promise<T> {
    const waited = this.waiting > 0;
    this.waiting++;
    const made = requestOrder();
    const start = async () => {
      if (isRequestCancelled()) {
        throw new Error('The request was cancelled while it waited for an earlier transaction to finish: nothing was sent.');
      }
      // Sent before that refusal was given ("it already happened — do not
      // send it again"): its client had not read it when it sent this one
      if (this.toldOnce && made <= this.toldOnce.upTo) throw new Error(this.toldOnce.message);
      // The call acts for the account selected when it was made, to its end:
      // one selected while it waited is not the one it was asked for
      const selected = waited ? await this.wallet.getAddress() : owner;
      if (selected !== owner) {
        this.show(selected);
        throw new Error(
          `The account selected in TronLink changed from ${owner} to ${selected} while this call waited for an earlier transaction: ` +
          `it was made for ${owner}, so nothing was prepared or sent. Call again to act for ${selected}.`,
        );
      }
      // Its result names the account; a failure need not
      const result = await call();
      this.show(owner);
      return result;
    };
    const run = this.queue.then(start, start).finally(() => { this.waiting--; });
    this.queue = run.catch(() => {});
    return run;
  }

  /** What a swap asks for, checked: before the wallet is asked anything. */
  private checkSwap(params: ChainSwapParams | ChainSwapV3Params) {
    const slippage = this.resolveSlippage(params.slippage);
    const checked = { slippage, ...validateSwapTokens(params) };
    this.assertSwapNetwork();
    return checked;
  }

  private async runSwap(params: ChainSwapParams, account?: string): Promise<ChainSwapResult & { status?: BroadcastStatus }> {
    const { slippage, amountIn, isTrxIn, isTrxOut } = this.checkSwap(params);

    // Resolve token addresses for Router API
    const fromTokenAddr = isTrxIn ? this.swapConstants.trxAddress : params.from_token;
    const toTokenAddr = isTrxOut ? this.swapConstants.trxAddress : params.to_token;

    // Swaps execute on the V2 router, so quote only routes made of V2 pools —
    // a quote from other pools could not be met there and the swap would revert
    const routeResp = await fetchRouterAPI(
      this.swapConstants.routerApiUrl,
      fromTokenAddr,
      toTokenAddr,
      String(amountIn),
      V2_POOL_TYPES,
    );
    const best = bestRouteWhere(
      routeResp.data ?? [],
      (versions) => versions.every((v) => v === 'v2'),
      { from: fromTokenAddr, to: toTokenAddr, amountIn },
      this.swapConstants.trxAddress,
      this.getWtrxAddress(),
    );
    if (!best) {
      throw new Error(
        `No SunSwap V2 route found for ${params.from_token} → ${params.to_token} (amount: ${params.amount}) ` +
        `on ${detectNetwork(this.config.network ?? this.config.tronGridUrl)}. If a V3 pool exists for this pair, try chain_swap_v3.`,
      );
    }

    const { route: bestRoute, path } = best;
    const expectedOutRaw = bestRoute.amountOutRaw;
    // A quote of nothing, or without its output, is no estimate either
    minAmountOut(expectedOutRaw, slippage);

    if (params.action === 'estimate') {
      return {
        action: 'estimate',
        from_token: params.from_token,
        to_token: params.to_token,
        amount_in: String(amountIn),
        expected_out: expectedOutRaw,
        success: true,
        message: `Route: ${routeNames(bestRoute)}` +
          `, expected: ${bestRoute.amountOut}` +
          (impactPercent(bestRoute.impact) ? `, price impact: ${impactPercent(bestRoute.impact)}` : ''),
      };
    }

    // Only now the wallet (read when the call was made): an estimate needs no connection to TronLink
    const owner = account as string;
    await this.assertBalance(owner, isTrxIn ? undefined : params.from_token, amountIn);

    // Execute swap via V2 router
    const routerAddress = this.config.sunswapRouter || this.swapConstants.v2Router;
    const minOutBig = minAmountOut(expectedOutRaw, slippage);
    // By the chain's time, which judges it: this machine's clock, if slow, would make every swap revert as expired
    const deadline = Math.floor((await this.latestBlockTime()) / 1000) + 1200;
    const pathHex = uint256Hex(path.length) + path.map((p) => padHex(to20ByteHex(p), 32)).join('');

    let functionSelector: string;
    let parameter: string;
    if (isTrxIn) {
      functionSelector = 'swapExactETHForTokens(uint256,address[],address,uint256)';
      parameter = uint256Hex(minOutBig) + uint256Hex(128) + padHex(to20ByteHex(owner), 32) + uint256Hex(deadline) + pathHex;
    } else {
      functionSelector = isTrxOut
        ? 'swapExactTokensForETH(uint256,uint256,address[],address,uint256)'
        : 'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)';
      parameter = uint256Hex(amountIn) + uint256Hex(minOutBig) + uint256Hex(160) +
        padHex(to20ByteHex(owner), 32) + uint256Hex(deadline) + pathHex;
    }

    const approvalTxId = isTrxIn
      ? undefined
      : await this.ensureTokenAllowance(owner, params.from_token, routerAddress, amountIn);

    const result = await this.afterApproval(approvalTxId, async () => {
      const unsignedTx = await this.buildContractCall(owner, routerAddress, functionSelector, parameter, {
        callValue: isTrxIn ? Number(amountIn) : 0,
        feeLimit: 150_000_000,
        failure: 'swap failed',
        noTransaction: 'No transaction returned from swap trigger',
      });
      return this.signAndBroadcast(unsignedTx);
    });
    return {
      action: 'execute',
      from_token: params.from_token,
      to_token: params.to_token,
      amount_in: String(amountIn),
      expected_out: expectedOutRaw,
      tx_id: result.txId,
      success: true,
      status: result.status,
      message: `Route: ${routeNames(bestRoute)}, account ${owner}${pendingNote(result)}`,
    };
  }

  /**
   * Refuse to start a transaction while one sent earlier has no known
   * outcome: if it still lands, it changes the balance or allowance the new
   * one is about to check, and a retried transfer would be sent twice. It is
   * settled once it is found in a final block — this call is then refused
   * once more, with its outcome, since a retry of it would repeat it (unless
   * its reply told that outcome already) — or once the final blocks are past
   * its expiration without it (the chain's time, not this machine's), when
   * sending it again is safe. While its block is not final yet, this waits.
   * A failed lookup settles nothing.
   *
   * One whose reply told it as done holds nothing up: no retry follows it.
   * It is told again, by a later call, only should it turn out otherwise once
   * final. One told as failed is held to, as one with no outcome: a retry
   * follows it.
   *
   * A swap's token approval is no transfer a retry could repeat: once it is
   * on-chain, the retried swap finds the allowance and goes ahead.
   */
  private async assertNoUnsettledTransactions(waitUntil = Date.now() + FINALITY_WAIT_MS): Promise<void> {
    for (const [txId, entry] of this.unsettled) {
      const { expiration, approval, contract, transfer, ref, told } = entry;
      const holds = !told || told.failed;
      // Judged by the record of final blocks (/walletsolidity): a block only
      // the latest ones hold may still be dropped, and its outcome with it
      let info: any;
      let inBlock: number | undefined;
      let expired: boolean;
      let seen: any;
      let unreceipted: any;
      let failed: boolean;
      for (;;) {
        [info, inBlock, expired, seen, unreceipted, failed] = [undefined, undefined, false, undefined, undefined, false];
        try {
          const receipt = async (api: 'wallet' | 'walletsolidity') => {
            const answer = await this.tronGridPost(`/${api}/gettransactioninfobyid`, { value: txId });
            if (answer?.id && !sameId(answer.id, txId)) throw new Error(`the node answered with the receipt of another transaction (${String(answer.id)})`);
            if (!answer?.id && !knowsNone(answer)) throw new Error(`the node gave no receipt and did not say it has none: ${JSON.stringify(answer).slice(0, 200)}`);
            return answer;
          };
          const body = async (api: 'wallet' | 'walletsolidity') => {
            const answer = await this.tronGridPost(`/${api}/gettransactionbyid`, { value: txId });
            if (answer?.txID && !sameId(answer.txID, txId)) throw new Error(`the node answered with another transaction (${String(answer.txID)})`);
            if (!answer?.txID && !knowsNone(answer)) throw new Error(`the node gave no transaction and did not say it has none: ${JSON.stringify(answer).slice(0, 200)}`);
            return answer;
          };
          // Only the record of final blocks tells what happened: what that of
          // the latest blocks holds may still be dropped, or be read from a
          // node behind or on another fork — it only tells whether to wait
          // (a lookup that fails takes nothing away from what the others tell: only if none tells it is it the answer)
          let unread: unknown;
          const tried = <T>(lookup: Promise<T>) => lookup.catch((err) => { unread ??= err; return undefined; });
          info = await tried(receipt('walletsolidity'));
          if (!info?.id) {
            seen = await tried(body('walletsolidity'));
            if (!seen?.txID) {
              const live = await receipt('wallet').catch(() => undefined);
              // Expired once the final blocks reach past its expiration without it
              // (a minute's margin: the lookups may reach nodes a few blocks apart),
              // and none of those it could be in holds it — a node may hold a
              // transaction in a block and still not find it by its id. Looked at
              // also while a node still tells it in a block: one stuck, or on a
              // fork dropped since, would hold it up for good
              const head = await this.latestBlockHeader('walletsolidity').catch((err) => { if (!live?.id) throw err; });
              if (head && head.timestamp > expiration + EXPIRY_MARGIN_MS) {
                const block = await this.finalBlockHolding(txId, ref, expiration, head);
                // (one that names no block it was made on is looked for by its id alone: every lookup must have answered)
                if (block === undefined && !ref && unread) throw unread;
                if (block === undefined) expired = true;
                else seen = { txID: txId, blockNumber: block };
              } else if (live?.id) {
                inBlock = Number(live.blockNumber);
              } else if (unread) {
                throw unread;
              }
            }
            // A contract call is judged by its final receipt alone: no other record tells what it did
            if (seen?.txID && contract) [unreceipted, seen] = [seen, undefined];
          }
          // (an outcome that cannot be read is asked again by the next call: neither "it happened" nor "it did not")
          // (a failure the receipt tells is one; only a contract call needs its outcome looked up)
          if (info?.id && !approval) {
            failed = contract
              ? (await this.callFailure(info, txId, 'walletsolidity')) !== undefined
              : info.result === 'FAILED' || (!!callOutcome(info.receipt?.result) && info.receipt.result !== 'SUCCESS');
          }
        } catch (err) {
          // (asked again by a later call: nothing read is judged by)
          if (!holds) {
            [info, inBlock, expired, seen] = [undefined, undefined, false, undefined];
            break;
          }
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`Could not check transaction ${txId}, sent earlier without a known outcome, so this transaction was not started: ${detail}`);
        }
        // A swap's approval is judged by the allowance the swap reads: it goes ahead
        if ((inBlock === undefined && !unreceipted) || approval || !holds) break;
        if (Date.now() + BROADCAST_LOOKUP_INTERVAL_MS > waitUntil || isRequestCancelled()) {
          const where = unreceipted
            ? `is in final block${unreceipted.blockNumber === undefined ? '' : ` ${unreceipted.blockNumber}`}, but its final receipt cannot be read yet: what it did is not known`
            : `is in block ${inBlock}, which is not final yet: its outcome may still change`;
          throw new Error(
            `Transaction ${txId}, sent earlier${told ? '' : ' without a known outcome'}, ${where}, so this transaction was not started. Ask again in a minute.`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, BROADCAST_LOOKUP_INTERVAL_MS));
      }
      // Put back meanwhile — its client cancelled before it read the reply, so
      // nothing of it was told — or settled by another call: judged as it is now
      if (this.unsettled.get(txId) !== entry) return this.assertNoUnsettledTransactions(waitUntil);
      if (inBlock !== undefined || unreceipted) {
        // (one told as done is looked at again by a later call, once final)
        if (approval) this.settled(txId);
        continue;
      }
      if (info?.id) {
        this.settled(txId);
        if (approval) continue;
        // Judged as when the result comes at once: a refused transfer is no transfer
        const moved = transfer && tokensMoved(eventsOf(info), transfer);
        // Final as its reply told it: nothing to tell again
        if (told && told.failed === failed && (failed || told.moved === moved)) continue;
        const refused = !failed && moved === 0n;
        // A client that cancels this call never sees the refusal, so the next call must get it
        if (!failed || told) onRequestCancelled(() => this.unsettled.set(txId, entry));
        // (told otherwise by its reply, from a block that was not final then)
        const landed = `${told ? 'What its reply told has changed: t' : 'T'}ransaction ${txId}, sent earlier${told ? '' : ' without a known outcome'}, ` +
          `is now on-chain in block ${info.blockNumber}`;
        throw this.once(
          failed
            ? `${landed}, but its contract call failed, so it did not happen. This transaction was not started; call again to send it.`
            : refused
              ? `${landed}, but its receipt records no transfer to ${transfer?.to}: the token did not move it. ` +
                'This transaction was not started. Read that one with chain_get_tx before sending again.'
              : `${landed}${transfer ? ` (the recipient received ${moved})` : ''}. This transaction was not started: if it repeats that one, it already happened — do not send it again. ` +
              'Otherwise call again to send it.',
        );
      }
      if (seen?.txID) {
        // On-chain, though the node gives no receipt for it (one that keeps
        // none would hold up every later transaction for good)
        // A transfer of TRX (a stake, a delegation) in a final block happened:
        // it has no call to fail
        this.settled(txId);
        if (approval || told) continue;
        // A client that cancels this call never sees the refusal, so the next call must get it
        onRequestCancelled(() => this.unsettled.set(txId, entry));
        const where = seen.blockNumber === undefined ? 'on-chain in a final block' : `on-chain in final block ${seen.blockNumber}`;
        throw this.once(
          `Transaction ${txId}, sent earlier without a known outcome, is ${where}. This transaction was not started: if it repeats that one, ` +
          'it already happened — do not send it again. Otherwise call again to send it.',
        );
      }
      if (expired) {
        // (asked of the chain it was sent to: an address made to serve another one meanwhile does not know it)
        await this.verifyNodeNetwork();
        // Expired without landing: it never happened, so sending it again is safe
        this.settled(txId);
        // ...though its reply told it as done: from a block dropped since, or before any block held it
        if (!told || told.failed) continue;
        onRequestCancelled(() => this.unsettled.set(txId, entry));
        throw this.once(
          `What its reply told has changed: transaction ${txId}, sent earlier, expired without being in a final block, so it did not ` +
          'happen. This transaction was not started; call again to send it.',
        );
      }
      // Told as done, and not final yet: a later call looks at it again
      if (!holds) continue;
      const validUntil = Number.isFinite(expiration) ? ` (it stays valid until ${new Date(expiration).toISOString()})` : '';
      throw new Error(
        approval
          ? `Token approval ${txId}, sent earlier for a swap, has no outcome yet${validUntil}. It changes the allowance ` +
            'a swap relies on, so this transaction was not started. Retry once the approval is on-chain or has expired.'
          : `Transaction ${txId}, sent earlier, has no outcome yet${validUntil}. It may still land, so this transaction ` +
            'was not started. Look it up by txID: once it is on-chain, do not send it again; if it expires without ' +
            'landing, it did not happen and can be sent again.',
      );
    }
    await this.awaitAccepted();
  }

  /**
   * The final block that holds `txId`, looked through from the block it was
   * made on to the first one past its expiration — none, once every one of
   * those is read and none holds it. Anything short of that (a block not
   * read, one whose transactions were not all given, final blocks that do
   * not reach past its expiration yet, a request cancelled) proves nothing:
   * this throws.
   */
  private async finalBlockHolding(txId: string, ref: Unsettled['ref'], expiration: number, head: { number: number; timestamp: number }): Promise<number | undefined> {
    // (a transaction names the block it was made on, and is valid only on a chain that holds it: one that names none is in no block)
    if (!ref) return undefined;
    const numberOf = (block: any) => Number(block?.block_header?.raw_data?.number);
    // (the one latest block read, which told it expired: another read may reach a node behind it)
    if (!Number.isSafeInteger(head.number) || head.number < 0) throw new Error('could not read the number of the latest final block');
    // A transaction names its block by the last two bytes of its number: the
    // latest such one by the time it expired, made minutes before (counted at
    // a block every 3 s back from the latest: a day more for slots without one)
    const by = Math.min(head.number, head.number - Math.floor(Math.max(0, head.timestamp - expiration) / BLOCK_INTERVAL_MS) + BLOCKS_PER_DAY);
    const made = by - ((by - parseInt(ref.bytes, 16)) & 0xffff);
    if (made < 0) return undefined;
    const block = await this.tronGridPost('/walletsolidity/getblockbynum', { num: made });
    if (!/^[0-9a-f]{64}$/i.test(String(block?.blockID)) || numberOf(block) !== made) {
      throw new Error(`could not read final block ${made}, the one ${txId} was made on`);
    }
    // Made on another block of that number: it is valid on another chain only
    if (block.blockID.slice(16, 32).toLowerCase() !== ref.hash.toLowerCase()) return undefined;
    for (let start = made + 1; start <= head.number; start += 100) {
      // (given up on: the client that asked is gone, and the next call asks again)
      if (isRequestCancelled()) throw new Error('the request was cancelled while the final blocks were looked through');
      const end = Math.min(start + 100, head.number + 1);
      const blocks = (await this.tronGridPost('/walletsolidity/getblockbylimitnext', { startNum: start, endNum: end }))?.block;
      const sorted = Array.isArray(blocks) ? [...blocks].sort((a, b) => numberOf(a) - numberOf(b)) : [];
      if (sorted.length !== end - start || sorted.some((b, i) => numberOf(b) !== start + i)) {
        throw new Error(`could not read final blocks ${start} to ${end - 1}, which ${txId} could be in`);
      }
      for (const b of sorted) {
        const transactions = Array.isArray(b.transactions) ? b.transactions : [];
        // (told by the hash of what it holds, not by an id a node names)
        if (transactions.some((t: any) => blockTransactionId(t) === txId.toLowerCase())) return numberOf(b);
        // Held by none of them only if the node gave them all: as many as its header names
        // (a header without its root says nothing of them: an empty block names the zero hash)
        const named = b.block_header?.raw_data?.txTrieRoot;
        if (typeof named !== 'string' || transactionsRoot(transactions) !== named.toLowerCase()) {
          throw new Error(`final block ${numberOf(b)}, which ${txId} could be in, was given without all of its transactions`);
        }
        // (no block past its expiration takes it in)
        if (Number(b.block_header?.raw_data?.timestamp) > expiration) return undefined;
      }
    }
    throw new Error(`the final blocks read (up to ${head.number}) do not reach past the expiration of ${txId} yet`);
  }

  /** A refusal that is given once (the next call goes ahead): also to the calls already made, which wait their turn. */
  private once(message: string): Error {
    // (and to those made until the request told it has its answer: a batch
    // goes on with its other steps first, and a retry sent meanwhile was
    // sent by a client that has not read this)
    const told = { upTo: Infinity, message };
    this.toldOnce = told;
    onRequestAnswered(() => { told.upTo = requestsMade(); });
    return new Error(message);
  }

  /** An unsettled transaction whose outcome is known now: it is not waited for a second time (see `awaitAccepted`). */
  private settled(txId: string): void {
    this.unsettled.delete(txId);
    if (this.accepted?.txId === txId) this.accepted = undefined;
  }

  /**
   * Wait until the transaction the node accepted last is in a block. A
   * transfer of TRX, a stake or a delegation is told as sent once the node
   * takes it, a few seconds before a block holds it: until then the account's
   * balance still counts what it spends, and the next transaction would be
   * checked — and put to the wallet — against money that is on its way out.
   */
  private async awaitAccepted(): Promise<void> {
    const sent = this.accepted;
    if (!sent) return;
    let expiryChecked = false;
    for (let attempt = 1; attempt <= EXECUTION_LOOKUP_ATTEMPTS; attempt++) {
      if (isRequestCancelled()) {
        throw new Error(`The request was cancelled while it waited for transaction ${sent.txId}, sent just before, to be in a block: nothing was sent.`);
      }
      try {
        const info = await this.tronGridPost('/wallet/gettransactioninfobyid', { value: sent.txId }).catch(() => undefined);
        // (a node that keeps no receipts still has the transaction itself, once a block holds it;
        // and one whose record of the latest blocks fails may still have that of the final ones)
        if (sameId(info?.id, sent.txId) || (await this.isTransactionOnChain(sent.txId, 1)) ||
          sameId((await this.tronGridPost('/walletsolidity/gettransactionbyid', { value: sent.txId }).catch(() => undefined))?.txID, sent.txId)) {
          this.accepted = undefined;
          return;
        }
        // Past its expiration without a block: it never happened. Looked at
        // at once (one sent long ago is not waited for), and at the end
        if (!expiryChecked || attempt === EXECUTION_LOOKUP_ATTEMPTS) {
          const expired = (await this.latestBlockTime()) > sent.expiration + EXPIRY_MARGIN_MS;
          expiryChecked = true;
          if (expired) {
            this.accepted = undefined;
            return;
          }
        }
      } catch {
        // node unreachable — try again
      }
      if (attempt < EXECUTION_LOOKUP_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, BROADCAST_LOOKUP_INTERVAL_MS));
    }
    throw new Error(
      `Transaction ${sent.txId}, sent just before, is not in a block yet, so the balance it leaves is not known: ` +
      'this transaction was not started. Call again in a moment.',
    );
  }

  /** The account a call of another tool told the client (tl_wallet_connect): the chain tools act for it without asking back. */
  accountTold(address: string): void {
    this.show(address);
  }

  /**
   * A read of the account selected in TronLink: its answer tells the client
   * which one — if it has one (a read that failed names none).
   */
  private async readSelected<T>(read: (address: string) => Promise<T>): Promise<T> {
    const address = await this.wallet.getAddress();
    const result = await read(address);
    this.show(address, true);
    return result;
  }

  /**
   * The account selected in TronLink, for a call that prepares a transaction.
   * It is refused — once — if that is not the account the client had last
   * been shown when it made the call: it checked one account (its balance,
   * its stake), and would be preparing a transaction for another without
   * knowing. Calls made side by side are all refused; one made once the
   * refusal was read goes ahead. A read does not settle a switch, though:
   * the account last shown by a call that acted (or by tl_wallet_connect)
   * must be this one too — a flow reads the balance, then sends, and would
   * send from the new account unasked.
   */
  private async accountToActFor(): Promise<string> {
    const made = requestOrder();
    const address = await this.wallet.getAddress();
    const other = this.accountsShownBefore(made).find((shown) => shown !== address);
    if (other) {
      // (this refusal names it; a transaction that went through does — see `oneAtATime`)
      this.show(address);
      throw new Error(
        `The account selected in TronLink changed from ${other} to ${address}: ` +
        `nothing was prepared or sent. Call again to act for ${address}.`,
      );
    }
    return address;
  }

  /**
   * Note an account the answer to this request names. The client has seen it
   * once that answer reaches it — not before (a batch goes on with its other
   * steps first), and never if it cancelled the request.
   */
  private show(address: string, read = false): void {
    // The later steps of a batch go on from what its earlier ones were told
    const here = this.shownHere();
    here.push({ address, read: read && [...this.shown, ...here].some((shown) => !shown.read) });
    onRequestRead(() => {
      // (the first account shown is the one the client works with, read or not)
      const entry = { upTo: requestsMade(), address, read: read && this.shown.some((shown) => !shown.read) };
      // One that tells nothing new is left out: what the client had been shown, whenever it asks, stays the same
      const last = this.shown.at(-1);
      if (last?.address === address && (entry.read || !last.read)) return;
      this.shown.push(entry);
      // Every request still to ask — the oldest one being handled included,
      // however long it waits — sees those shown before it was made: of them,
      // only the last one, and the last one of a call that acted, tell it anything
      if (this.shown.length > 1000) {
        const oldest = oldestRequestRunning();
        const seenByAll = this.shown.filter((shown) => shown.upTo < oldest);
        const telling = [seenByAll.at(-1), seenByAll.filter((shown) => !shown.read).at(-1)];
        this.shown = this.shown.filter((shown) => shown.upTo >= oldest || telling.includes(shown));
      }
    });
  }

  /** The accounts the request being handled was told of so far: a batch's earlier steps. */
  private shownHere(): Array<{ address: string; read: boolean }> {
    return keptForRequest(this, () => []);
  }

  /**
   * The accounts the client had last been shown when it made request `made`
   * (see `requestOrder`) — by any answer, and by one of a call that acted —
   * and those the request itself has been told of since, in earlier steps.
   */
  private accountsShownBefore(made: number): string[] {
    const last = (shown: Array<{ address: string; read: boolean }>) =>
      [shown.at(-1)?.address, shown.filter((entry) => !entry.read).at(-1)?.address];
    return [...last(this.shown.filter((shown) => shown.upTo < made)), ...last(this.shownHere())]
      .filter((address): address is string => !!address);
  }

  /**
   * Refuse a transfer or swap the account cannot fund, before it is signed.
   * `amount` is in the smallest unit of `token` (a TRC20 contract), or SUN for TRX.
   */
  private async assertBalance(owner: string, token: string | undefined, amount: bigint): Promise<void> {
    let balance: bigint;
    if (!token) {
      const account = await this.tronGridPost('/wallet/getaccount', { address: owner, visible: true });
      balance = sunBalanceOf(account);
    } else {
      const result = await this.tronGridPost('/wallet/triggerconstantcontract', {
        owner_address: owner,
        contract_address: token,
        function_selector: 'balanceOf(address)',
        parameter: padHex(to20ByteHex(owner), 32),
        visible: true,
      });
      const value = constantValue(result);
      if (value === undefined) throw new Error(`Could not read the balance of ${token}: balanceOf() failed.`);
      balance = BigInt('0x' + value);
    }
    if (balance < amount) {
      throw new Error(
        `Insufficient balance: have ${balance}, need ${amount} (smallest unit of ${token ?? 'TRX, i.e. SUN'}).`,
      );
    }
  }

  /**
   * Run the steps of a swap that follow its token approval. If one fails, say
   * that the approval is already on-chain and is not rolled back — and that
   * the swap did not happen, unless its outcome is still unknown.
   */
  private async afterApproval<T>(approvalTxId: string | undefined, steps: () => Promise<T>): Promise<T> {
    try {
      return await steps();
    } catch (err) {
      if (!approvalTxId) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const unknown = err instanceof OutcomeUnknownError;
      const note = `${msg.replace(/[.!]?$/, '.')} Before that, the token approval for this swap (tx ${approvalTxId}) was confirmed in TronLink and is on-chain: ` +
        `its fee was paid, and ${unknown
          ? 'the swap uses it up if it did happen — read the allowance before counting on it'
          : 'it remains in effect (a later swap of that amount needs no new one) — the swap itself did not happen'}.`;
      throw unknown ? new OutcomeUnknownError(note) : new Error(note);
    }
  }

  /** Build an unsigned contract call, turning the node's refusal into an error. */
  private async buildContractCall(
    owner: string,
    contractAddress: string,
    functionSelector: string,
    parameter: string,
    options: { callValue: number; feeLimit: number; failure: string; noTransaction: string },
  ): Promise<Record<string, unknown>> {
    const triggerResult = await this.tronGridPost('/wallet/triggersmartcontract', {
      owner_address: owner,
      contract_address: contractAddress,
      function_selector: functionSelector,
      parameter,
      fee_limit: options.feeLimit,
      call_value: options.callValue,
      visible: true,
    });

    if (triggerResult.result?.code) {
      throw new Error(triggerResult.result.message ? decodeNodeMessage(triggerResult.result.message) : options.failure);
    }
    if (!triggerResult.transaction) throw new Error(options.noTransaction);
    assertBuilt(triggerResult.transaction, 'TriggerSmartContract', {
      owner_address: owner, contract_address: contractAddress, data: selector(functionSelector) + parameter, call_value: options.callValue,
    }, undefined, options.feeLimit);
    return triggerResult.transaction;
  }

  /** Approve the spender if the current allowance is too low. Returns the approval txId, if one was sent. */
  private async ensureTokenAllowance(
    owner: string,
    tokenAddress: string,
    spender: string,
    requiredAmount: bigint,
  ): Promise<string | undefined> {
    const readAllowance = async () => {
      const allowanceResult = await this.tronGridPost('/wallet/triggerconstantcontract', {
        owner_address: owner,
        contract_address: tokenAddress,
        function_selector: 'allowance(address,address)',
        parameter: padHex(to20ByteHex(owner), 32) + padHex(to20ByteHex(spender), 32),
        visible: true,
      });
      const allowanceHex = constantValue(allowanceResult);
      if (allowanceHex === undefined) throw new Error(`Could not read the allowance of ${tokenAddress}: allowance() failed.`);
      return BigInt('0x' + allowanceHex);
    };

    const current = await readAllowance();
    if (current >= requiredAmount) return undefined;

    // Approve only what this swap spends: an unlimited allowance would let the
    // router move the rest of the user's tokens later
    const approveParam =
      padHex(to20ByteHex(spender), 32) +
      uint256Hex(requiredAmount);

    // Run by the node without sending it first: a token that would refuse
    // the approval (some take a new allowance only once the old one is 0)
    // is not approved for a fee, to find that out. A node that cannot run it
    // tells nothing: the approval goes ahead as before
    const trial = await this.tronGridPost('/wallet/triggerconstantcontract', {
      owner_address: owner, contract_address: tokenAddress, function_selector: 'approve(address,uint256)', parameter: approveParam, visible: true,
    }).catch(() => undefined);
    // (failed or reverted. Not "false" returned: some tokens return it, or nothing, from a call that went through)
    const reason = trial === undefined ? undefined : constantFailure(trial);
    if (reason !== undefined) {
      throw new Error(
        `Token approval: ${tokenAddress} would refuse an allowance of ${requiredAmount} for the router (${reason}); its allowance now is ${current}` +
        (current > 0n ? ' — some tokens take a new allowance only once the old one is 0, which this server cannot set' : '') +
        '. Nothing was signed, and the swap was not sent.',
      );
    }

    const triggerResult = await this.tronGridPost('/wallet/triggersmartcontract', {
      owner_address: owner,
      contract_address: tokenAddress,
      function_selector: 'approve(address,uint256)',
      parameter: approveParam,
      fee_limit: TOKEN_FEE_LIMIT_SUN,
      call_value: 0,
      visible: true,
    });

    if (triggerResult.result?.code) {
      const msg = triggerResult.result.message
        ? decodeNodeMessage(triggerResult.result.message)
        : 'approve failed';
      throw new Error(`Token approval failed: ${msg}`);
    }

    const unsignedTx = triggerResult.transaction;
    if (!unsignedTx) throw new Error('No transaction returned from approve');
    assertBuilt(unsignedTx, 'TriggerSmartContract', {
      owner_address: owner, contract_address: tokenAddress, data: selector('approve(address,uint256)') + approveParam, call_value: 0,
    }, undefined, TOKEN_FEE_LIMIT_SUN);

    let approval: BroadcastOutcome;
    try {
      approval = await this.signAndBroadcast(unsignedTx, { approval: true });
    } catch (err) {
      const msg = `Token approval: ${err instanceof Error ? err.message : String(err)} — the swap was not sent.`;
      throw err instanceof OutcomeUnknownError ? new OutcomeUnknownError(msg) : new Error(msg);
    }
    if (approval.status === 'pending') {
      throw new Error(
        `Token approval ${approval.txId} was broadcast but is not confirmed yet, so the swap was not sent. ` +
        'Retry the swap once the approval is on-chain.',
      );
    }
    // A token can leave the allowance as it was without failing the call: the
    // swap would then revert, and cost its fee
    const readBack = () => readAllowance().catch((err) => {
      throw new Error(`Token approval ${approval.txId} was confirmed, but the allowance could not be read back, so the swap was not sent: ${err instanceof Error ? err.message : String(err)}`);
    });
    let approved = await readBack();
    if (approved < requiredAmount) {
      // Once more, a block later: this read may have reached a node that is a block behind
      await new Promise((resolve) => setTimeout(resolve, BROADCAST_LOOKUP_INTERVAL_MS));
      approved = await readBack();
    }
    if (approved < requiredAmount) {
      throw new Error(
        `Token approval ${approval.txId} was confirmed, but the allowance is still ${approved}, below the ${requiredAmount} this swap needs: ` +
        'the token did not accept the approval. The swap was not sent.',
      );
    }
    return approval.txId;
  }

  // ── 10. setupMultisig ──────────────────────────────────

  async setupMultisig(params: ChainSetupMultisigParams): Promise<ChainTxResult> {
    const cosigners = params.cosigner_addresses;
    // A permission holds at most 5 keys: this account plus up to 4 co-signers
    if (!Array.isArray(cosigners) || cosigners.length === 0 || cosigners.length > 4) {
      throw new Error('cosigner_addresses must list 1 to 4 co-signer addresses.');
    }
    cosigners.forEach((addr, i) => assertTronAddress(`cosigner_addresses[${i}]`, addr));
    assertPositiveInteger('threshold', params.threshold, cosigners.length + 1);
    // (what the list itself shows is refused before the wallet is asked anything)
    if (new Set(cosigners.map((addr) => to20ByteHex(addr))).size !== cosigners.length) {
      throw new Error('cosigner_addresses must be distinct and must not include this account.');
    }
    const owner = await this.accountToActFor();

    const distinct = new Set([owner, ...cosigners].map((addr) => to20ByteHex(addr)));
    if (distinct.size !== cosigners.length + 1) {
      throw new Error('cosigner_addresses must be distinct and must not include this account.');
    }
    const keys = [
      { address: owner, weight: 1 },
      ...params.cosigner_addresses.map((addr) => ({ address: addr, weight: 1 })),
    ];
    return this.oneAtATime(owner, () => this.runSetupMultisig(params, owner, keys));
  }

  private async runSetupMultisig(
    params: ChainSetupMultisigParams,
    owner: string,
    keys: Array<{ address: string; weight: number }>,
  ): Promise<ChainTxResult> {
    await this.assertNoUnsettledTransactions();
    // The chain charges 100 TRX for a change of permissions: without them it would be signed for nothing
    await this.assertBalance(owner, undefined, PERMISSION_UPDATE_FEE_SUN);

    const unsignedTx = await this.tronGridPost('/wallet/accountpermissionupdate', {
      owner_address: owner,
      owner: {
        type: 0,
        permission_name: 'owner',
        threshold: 1,
        keys: [{ address: owner, weight: 1 }],
      },
      actives: [
        {
          type: 2,
          permission_name: params.permission_name || 'active0',
          threshold: params.threshold,
          operations: ACTIVE_OPERATIONS,
          keys,
        },
      ],
      visible: true,
    });

    if (unsignedTx.Error) {
      // A witness (super representative) account must keep its witness permission, which this update does not carry
      if (String(unsignedTx.Error).includes('witness permission is missed')) {
        throw new Error('This account is a witness (super representative): its permissions cannot be set up with this tool. Nothing was changed.');
      }
      throw new Error(String(unsignedTx.Error));
    }
    // (its permissions are compared below)
    assertBuilt(unsignedTx, 'AccountPermissionUpdateContract', { owner_address: owner }, undefined, undefined, ['owner', 'actives', 'witness']);
    // Who may sign for the account from now on: this account alone as owner,
    // and the one active permission asked for — no other key, no other threshold
    const built = unsignedTx.raw_data.contract[0].parameter.value;
    const signers = (permission: any) => (Array.isArray(permission?.keys) ? permission.keys : [])
      .map((key: any) => `${/^41[0-9a-fA-F]{40}$/.test(String(key.address)) ? hexToAddress(key.address) : key.address}:${key.weight}`).sort().join(',');
    const active = Array.isArray(built.actives) && built.actives.length === 1 ? built.actives[0] : undefined;
    if (built.witness !== undefined || signers(built.owner) !== `${owner}:1` || Number(built.owner?.threshold) !== 1 ||
      !active || Number(active.threshold) !== params.threshold || signers(active) !== keys.map((key) => `${key.address}:${key.weight}`).sort().join(',') ||
      String(active.operations).toLowerCase() !== ACTIVE_OPERATIONS) {
      throw new Error('The node built another permission update than the one asked for (its signers, thresholds or what they may sign): nothing was signed.');
    }

    const result = await this.signAndBroadcast(unsignedTx);
    return {
      success: result.success,
      tx_id: result.txId,
      message: `Multisig configured for account ${owner}: threshold=${params.threshold}, cosigners=${params.cosigner_addresses.join(',')}. ` +
        'Once the transaction is in a block (a few seconds), the account\'s previous permissions are replaced: owner is this account alone, and this is its only active permission.',
    };
  }

  // ── 11. createMultisigTx ───────────────────────────────

  async createMultisigTx(params: ChainCreateMultisigTxParams): Promise<ChainUnsignedTxResult> {
    assertTronAddress('to', params.to);
    assertPositiveInteger('amount_sun', params.amount_sun);
    const permissionId = params.permission_id ?? 2;
    // 0 is owner, 1 witness; active permissions start at 2
    if (!Number.isInteger(permissionId) || permissionId < 2) {
      throw new Error(`Invalid permission_id: ${JSON.stringify(params.permission_id)}. Active permissions start at 2.`);
    }
    const owner = await this.accountToActFor();
    // After a transaction that is under way: a setup of permissions still to
    // be confirmed in TronLink would leave this one signed for in vain
    return this.oneAtATime(owner, () => this.runCreateMultisigTx(params, owner, permissionId));
  }

  private async runCreateMultisigTx(params: ChainCreateMultisigTxParams, owner: string, permissionId: number): Promise<ChainUnsignedTxResult> {
    // A setup of permissions sent just before is in a block a few seconds
    // later: until then the account does not have the permission — and one
    // whose outcome is not known may yet change who can sign for it
    await this.assertNoUnsettledTransactions();
    // Not signed here, so not checked by the signing path: the node must be
    // of the network this server is set for, or the co-signers would be
    // handed a transaction of another chain
    await this.verifyNodeNetwork();
    // The node builds a transfer for any permission number: one the account
    // does not have could never be signed for
    const account = await this.tronGridPost('/wallet/getaccount', { address: owner, visible: true });
    const permissions: any[] = Array.isArray(account.active_permission) ? account.active_permission : [];
    const actives: number[] = permissions.map((p: any) => Number(p?.id));
    // What a permission may sign is a bit per contract type, the lowest bit
    // of the first byte first: a transfer of TRX is type 1
    const operations = String(permissions.find((p: any) => Number(p?.id) === permissionId)?.operations ?? '');
    if (actives.includes(permissionId) && !(/^[0-9a-f]{64}$/i.test(operations) && (parseInt(operations.slice(0, 2), 16) & 0b10) !== 0)) {
      throw new Error(
        `Active permission ${permissionId} of account ${owner} may not sign a transfer of TRX (its operations: ${operations || 'none given'}): ` +
        'the signatures collected for one could never send it. Nothing was created.',
      );
    }
    if (!actives.includes(permissionId)) {
      throw new Error(
        `Account ${owner} has no active permission ${permissionId}` +
        (actives.length > 0 ? ` (it has: ${actives.join(', ')})` : account.address ? ' (it has none set up: the default, 2, exists once permissions are set)' : ' (the account is not activated)') +
        '. Nothing was created.',
      );
    }
    const built = await this.tronGridPost('/wallet/createtransaction', {
      owner_address: owner,
      to_address: params.to,
      amount: params.amount_sun,
      Permission_id: permissionId,
      visible: true,
    });

    if (built.Error) {
      throw new Error(decodeNodeMessage(built.Error));
    }
    let unsignedTx = built;
    // A node that refuses answers with a code and a message, not a transaction;
    // one that answers nothing gives none either. Told as created, there would
    // be nothing for the co-signers to sign
    const refusal = unsignedTx.result?.code !== undefined || unsignedTx.result?.result === false ? unsignedTx.result : unsignedTx;
    if (refusal.code !== undefined || refusal.result === false) {
      throw new Error(`The node did not create the transaction: ${decodeNodeMessage(refusal.message) || refusal.code || 'no reason given'}. Nothing was created.`);
    }
    try {
      assertTransactionId(unsignedTx);
    } catch {
      throw new Error('The node returned no transaction (no txID with the raw transaction it names): nothing was created, and there is nothing to pass on for signing.');
    }
    if (!Array.isArray(unsignedTx.raw_data?.contract) || unsignedTx.raw_data.contract.length === 0) {
      throw new Error('The node returned a transaction without its contents: nothing was created, and there is nothing to pass on for signing.');
    }
    try {
      assertBuilt(unsignedTx, 'TransferContract', { owner_address: owner, to_address: params.to, amount: params.amount_sun }, permissionId);
    } catch (error) {
      throw new Error(`${(error as Error).message.replace(': nothing was signed.', '')}: nothing was created, and there is nothing to pass on for signing.`);
    }
    // A node builds a transaction that expires in about a minute: no time
    // for others to sign it. It is given the time the multisig service keeps
    // it for by default — a transaction may be broadcast until 24 hours after
    // it was built, at most. By the chain's time, which judges it
    const now = await this.latestBlockTime();
    const builtExpiration = Number(unsignedTx.raw_data?.expiration);
    if (!(builtExpiration > now)) {
      throw new Error(`The node returned a transaction that has expired already (${Number.isFinite(builtExpiration) ? new Date(builtExpiration).toISOString() : 'no expiration'}): nothing was created, and there is nothing to pass on for signing.`);
    }
    unsignedTx = extendTransactionExpiration(unsignedTx, Math.max(0, now + MULTISIG_LIFETIME_MS - builtExpiration));
    const expiration = Number(unsignedTx.raw_data.expiration);
    // The co-signers sign the raw bytes (the txID is their hash): those must be this transfer too
    try {
      assertRawTransfer(unsignedTx.raw_data_hex, { owner, to: params.to, amount: params.amount_sun, permissionId, expiration });
    } catch (error) {
      throw new Error(`${(error as Error).message}: nothing was created, and there is nothing to pass on for signing.`);
    }

    return {
      transaction: unsignedTx,
      tx_id: unsignedTx.txID,
      from: owner,
      expires_at: new Date(expiration).toISOString(),
      message: `Transfer of ${params.amount_sun} SUN from ${owner} to ${params.to}, to be signed under its active permission ${permissionId} ` +
        `before ${new Date(expiration).toISOString()}: after that it can no longer be broadcast.`,
    } as ChainUnsignedTxResult;
  }

  // ── 12. signMultisigTx ────────────────────────────────

  async signMultisigTx(_params: ChainSignMultisigTxParams): Promise<ChainSignedTxResult> {
    throw new Error('Multisig signing is not supported yet.');
  }

  // ── 13. getStakingInfo ────────────────────────────────

  async getStakingInfo(address?: string): Promise<ChainStakingInfo & { delegated_bandwidth_sun: number; delegated_energy_sun: number }> {
    if (address !== undefined) assertTronAddress('address', address);
    if (!address) return this.readSelected((selected) => this.getStakingInfo(selected));
    const addr = address;

    const readAccount = () => this.tronGridPost('/wallet/getaccount', {
      address: addr,
      visible: true,
    }, { exactNumbers: true });
    // Unstaked TRX is pending or withdrawable by the latest block's time, as
    // the chain judges a withdrawal (java-tron: expire time <= that time) —
    // not by this machine's clock, which may be off. An account with no
    // unstaking needs no time: its record is all there is to tell. With
    // some, the time is read first and the account again after it: what is
    // told is then the account as it was when read — unless an entry ended
    // while it was read, which one cancelled just before could be taken for
    // (told as withdrawable): then, and only then (an entry about to end),
    // the time is read once more, and the account again if one did end
    let account = await readAccount();
    let now = 0;
    for (let attempt = 1; (account.unfrozenV2 ?? []).length > 0; attempt++) {
      now = await this.latestBlockTime();
      const readAt = Date.now();
      account = await readAccount();
      const waiting: number[] = (account.unfrozenV2 ?? [])
        .map((uf: { unfreeze_expire_time?: number }) => uf.unfreeze_expire_time ?? 0)
        .filter((end: number) => end > now);
      // The chain's time moved on by about as long as the read took; a minute's margin on top
      if (waiting.every((end) => end > now + (Date.now() - readAt) + EXPIRY_MARGIN_MS)) break;
      const after = await this.latestBlockTime();
      // After three tries, such an entry is told as still waiting: it was, at the time read first
      if (waiting.every((end) => end > after) || attempt === 3) break;
    }

    // Parse Stake 2.0 frozen balance
    const frozenV2 = account.frozenV2 ?? [];
    let frozenBandwidthSun = 0n;
    let frozenEnergySun = 0n;

    for (const frozen of frozenV2) {
      const amount = BigInt(frozen.amount ?? 0);
      // (staked for votes only, under Stake 1.0's rules: neither bandwidth nor energy)
      if (frozen.type === 'TRON_POWER' || frozen.type === 2) continue;
      if (frozen.type === 'ENERGY' || frozen.type === 1) {
        frozenEnergySun += amount;
      } else {
        // type === 'BANDWIDTH' or undefined (default is BANDWIDTH)
        frozenBandwidthSun += amount;
      }
    }
    // What was staked and then delegated to another account is not in frozenV2:
    // still this account's stake (in the total), but not to be unstaked or
    // delegated again until it is taken back
    const delegatedBandwidthSun = BigInt(account.delegated_frozenV2_balance_for_bandwidth ?? 0);
    const delegatedEnergySun = BigInt(account.account_resource?.delegated_frozenV2_balance_for_energy ?? 0);

    // Parse votes
    const votes: Array<{ sr_address: string; vote_count: number }> = [];
    for (const vote of account.votes ?? []) {
      votes.push({
        sr_address: vote.vote_address ?? '',
        vote_count: vote.vote_count ?? 0,
      });
    }

    // Parse unstaking (Stake 2.0): an entry still waiting is pending; one
    // whose waiting period is over can be withdrawn (getaccount does not add
    // it up). Both come from this one account record — asked apart, an
    // unstaking cancelled in between would show in one and not the other
    const unfreezeV2 = account.unfrozenV2 ?? [];
    const unfreezePending: ChainStakingInfo['unfreeze_pending'] = [];
    let canWithdrawSun = 0n;
    for (const uf of unfreezeV2) {
      if ((uf.unfreeze_expire_time ?? 0) <= now) {
        canWithdrawSun += BigInt(uf.unfreeze_amount ?? 0);
        continue;
      }
      unfreezePending.push({
        resource: uf.type === 'ENERGY' || uf.type === 1 ? 'ENERGY' : 'BANDWIDTH',
        unfreeze_amount_sun: sunTold(BigInt(uf.unfreeze_amount ?? 0)),
        unfreeze_expire_time: uf.unfreeze_expire_time ?? 0,
      });
    }


    return {
      address: addr,
      frozen_bandwidth_sun: sunTold(frozenBandwidthSun),
      frozen_energy_sun: sunTold(frozenEnergySun),
      frozen_bandwidth_trx: sunToTrx(frozenBandwidthSun),
      frozen_energy_trx: sunToTrx(frozenEnergySun),
      total_frozen_trx: sunToTrx(frozenBandwidthSun + frozenEnergySun + delegatedBandwidthSun + delegatedEnergySun),
      // Not in frozen_*, which is what can be unstaked or delegated
      delegated_bandwidth_sun: sunTold(delegatedBandwidthSun),
      delegated_energy_sun: sunTold(delegatedEnergySun),
      votes,
      unfreeze_pending: unfreezePending,
      can_withdraw_amount_sun: sunTold(canWithdrawSun),
    };
  }

  // ── 14. swapV3 (Router API + V3 router execution) ──────

  async swapV3(params: ChainSwapV3Params): Promise<ChainSwapV3Result> {
    if (params.action !== 'execute') return this.runSwapV3(params);
    this.checkSwapV3(params);
    const owner = await this.accountToActFor();
    return this.oneAtATime(owner, async () => {
      await this.assertNoUnsettledTransactions(); // before the quote is asked for
      return this.runSwapV3(params, owner);
    });
  }

  /** What a V3 swap asks for, checked: before the wallet is asked anything. */
  private checkSwapV3(params: ChainSwapV3Params) {
    const feeTier = params.fee_tier ?? 3000;
    if (!V3_FEE_TIERS.includes(feeTier)) {
      throw new Error(`Invalid fee_tier: ${JSON.stringify(params.fee_tier)}. Must be one of ${V3_FEE_TIERS.join(', ')}.`);
    }
    const sqrtPriceLimitText = params.sqrt_price_limit === undefined ? '0' : String(params.sqrt_price_limit).trim();
    if (!/^\d+$/.test(sqrtPriceLimitText) || BigInt(sqrtPriceLimitText) >= 1n << 160n) {
      throw new Error(`Invalid sqrt_price_limit: ${JSON.stringify(params.sqrt_price_limit)}. Must be a whole number below 2^160.`);
    }
    const checked = validateSwapTokens(params);
    if (checked.isTrxOut) {
      // exactInputSingle pays out the pool's token, WTRX, not TRX
      throw new Error('SunSwap V3 swaps cannot pay out TRX (the V3 router returns WTRX). Use chain_swap to receive TRX.');
    }
    return { feeTier, sqrtPriceLimitText, ...this.checkSwap(params) };
  }

  private async runSwapV3(params: ChainSwapV3Params, account?: string): Promise<ChainSwapV3Result & { status?: BroadcastStatus }> {
    const { feeTier, sqrtPriceLimitText, slippage, amountIn, isTrxIn, isTrxOut } = this.checkSwapV3(params);

    // Resolve token addresses for Router API
    const fromTokenAddr = isTrxIn ? this.swapConstants.trxAddress : params.from_token;
    const toTokenAddr = isTrxOut ? this.swapConstants.trxAddress : params.to_token;

    const routerAddress = this.config.sunswapV3Router || this.swapConstants.v3Router;
    const sqrtPriceLimit = BigInt(sqrtPriceLimitText);
    const tokenIn = isTrxIn ? this.getWtrxAddress() : params.from_token;
    const tokenOut = params.to_token;

    // The swap executes in the V3 pool of the chosen fee tier, so only a
    // quote of that pool alone counts. The quote service gives its best
    // routes: the pool need not be one of them, and is then looked up on-chain
    const routeResp = await fetchRouterAPI(
      this.swapConstants.routerApiUrl,
      fromTokenAddr,
      toTokenAddr,
      String(amountIn),
      V3_POOL_TYPES,
    );
    const best = bestRouteWhere(
      routeResp.data ?? [],
      (versions, fees) => versions.length === 1 && versions[0] === 'v3' && fees[0] === feeTier,
      { from: fromTokenAddr, to: toTokenAddr, amountIn },
      this.swapConstants.trxAddress,
      this.getWtrxAddress(),
    );
    if (!best) {
      const pool = await this.v3Pool(routerAddress, tokenIn, tokenOut, feeTier);
      if (!pool) {
        throw new Error(
          `No SunSwap V3 pool with fee tier ${feeTier} found for ${params.from_token} → ${params.to_token} ` +
          `(amount: ${params.amount}). Try another fee_tier (${V3_FEE_TIERS.join(', ')}).`,
        );
      }
      if (params.action === 'estimate') {
        throw new Error(
          `The SunSwap V3 pool with fee tier ${feeTier} for ${params.from_token} → ${params.to_token} exists (${pool}), but the quote service ` +
          'only quotes its best routes, and this pool alone is not one of them for this amount: there is no estimate for it. ' +
          'Executing the swap quotes it by simulating it from your account, before anything is signed; or estimate another fee_tier.',
        );
      }
    }
    // A quote of nothing, or without its output, is no estimate either
    if (best) minAmountOut(best.route.amountOutRaw, slippage);
    const routeTold = best ? routeNames(best.route) : `SunSwap V3 pool, fee tier ${feeTier} (quoted by simulating the swap)`;

    if (params.action === 'estimate' && best) {
      return {
        action: 'estimate',
        from_token: params.from_token,
        to_token: params.to_token,
        amount_in: String(amountIn),
        expected_out: best.route.amountOutRaw,
        fee_tier: feeTier,
        success: true,
        price_impact: impactPercent(best.route.impact),
        message: `Route: ${routeTold}, expected: ${best.route.amountOut}` +
          // The quote service knows nothing of a price limit
          (sqrtPriceLimit === 0n ? '' : '. This estimate is without the price limit (sqrt_price_limit): whether the swap can be made within it, ' +
            'and how much of it, is found when it is executed — by simulating it, before anything is signed'),
      };
    }

    const owner = account as string;
    await this.assertBalance(owner, isTrxIn ? undefined : params.from_token, amountIn);

    // By the chain's time, which judges it: this machine's clock, if slow, would make every swap revert as expired
    const deadline = Math.floor((await this.latestBlockTime()) / 1000) + 1200;

    // Approve token to V3 router if not TRX
    const approvalTxId = isTrxIn
      ? undefined
      : await this.ensureTokenAllowance(owner, params.from_token, routerAddress, amountIn);

    const exactInputSingle = 'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))';
    // exactInputSingle need not spend all of the input — a price limit, or
    // liquidity that thinned out while the user was confirming, can stop it
    // part-way. Unspent TRX would stay in the router, where anyone can claim
    // it with refundETH(), so a TRX swap refunds it in the same transaction.
    const call = (minOut: bigint): [string, string] => {
      const parameter =
        padHex(to20ByteHex(tokenIn), 32) +
        padHex(to20ByteHex(tokenOut), 32) +
        uint256Hex(feeTier) +
        padHex(to20ByteHex(owner), 32) +
        uint256Hex(deadline) +
        uint256Hex(amountIn) +
        uint256Hex(minOut) +
        uint256Hex(sqrtPriceLimit);
      return isTrxIn
        ? ['multicall(bytes[])', encodeBytesArray([selector(exactInputSingle) + parameter, selector('refundETH()')])]
        : [exactInputSingle, parameter];
    };
    const callValue = isTrxIn ? Number(amountIn) : 0;

    let expectedOutRaw = '';
    const result = await this.afterApproval(approvalTxId, async () => {
      // The very swap, run by the node without sending it (the allowance is
      // there by now): what this pool gives for it as things are, within the
      // price limit — or why it would fail, before a fee is paid to find out
      const simulated = await this.simulateV3Swap(owner, routerAddress, call(0n), callValue, isTrxIn);
      // The quote service's quote is of the whole amount, without a price
      // limit; with a limit, or without a quote of this pool, the simulation is the quote
      expectedOutRaw = best && sqrtPriceLimit === 0n ? best.route.amountOutRaw : String(simulated);
      const minOut = minAmountOut(expectedOutRaw, slippage);
      if (simulated < minOut) {
        throw new Error(
          `The swap would deliver ${simulated} as things are, less than the least accepted (${minOut}: ${expectedOutRaw} quoted, ${slippage}% slippage): ` +
          'the price has moved since the quote. The swap was not signed.',
        );
      }
      const [functionSelector, callParameter] = call(minOut);
      const unsignedTx = await this.buildContractCall(
        owner,
        routerAddress,
        functionSelector,
        callParameter,
        {
          callValue,
          feeLimit: 200_000_000,
          failure: 'SunSwap V3 swap failed',
          noTransaction: 'No transaction returned from SunSwap V3 trigger',
        },
      );
      return this.signAndBroadcast(unsignedTx);
    });
    return {
      action: 'execute',
      from_token: params.from_token,
      to_token: params.to_token,
      amount_in: String(amountIn),
      expected_out: expectedOutRaw,
      fee_tier: feeTier,
      tx_id: result.txId,
      success: true,
      status: result.status,
      price_impact: best ? impactPercent(best.route.impact) : undefined,
      message: `Route: ${routeTold}, account ${owner}${pendingNote(result)}`,
    };
  }

  /** The SunSwap V3 pool of a pair and fee tier, as the router's own factory has it — undefined if there is none. */
  private async v3Pool(router: string, tokenA: string, tokenB: string, fee: number): Promise<string | undefined> {
    const view = async (contract: string, functionSelector: string, parameter = '') => {
      const value = constantValue(await this.tronGridPost('/wallet/triggerconstantcontract', {
        owner_address: router, contract_address: contract, function_selector: functionSelector, parameter, visible: true,
      }));
      if (value === undefined || value.length < 64) {
        throw new Error(`Could not ask SunSwap V3 whether the pool exists (${functionSelector} gave no answer). Try again.`);
      }
      return value.slice(24, 64);
    };
    const factory = hexToAddress(`41${await view(router, 'factory()')}`);
    const pool = await view(factory, 'getPool(address,address,uint24)', padHex(to20ByteHex(tokenA), 32) + padHex(to20ByteHex(tokenB), 32) + uint256Hex(fee));
    return /^0+$/.test(pool) ? undefined : hexToAddress(`41${pool}`);
  }

  /**
   * What a V3 swap would deliver if it were sent now: the node runs the call
   * without sending it. Fails, with the contract's reason, if the swap would
   * (a price limit that cannot be met, no liquidity) — nothing is signed then.
   */
  private async simulateV3Swap(
    owner: string, router: string, [functionSelector, parameter]: [string, string], callValue: number, multicall: boolean,
  ): Promise<bigint> {
    const response = await this.tronGridPost('/wallet/triggerconstantcontract', {
      owner_address: owner, contract_address: router, function_selector: functionSelector, parameter, call_value: callValue, visible: true,
    });
    const failure = constantFailure(response);
    const value = failure === undefined ? constantValue(response) : undefined;
    if (value === undefined) {
      const reason = failure ?? (decodeNodeMessage(response?.result?.message) || 'no reason given');
      const meaning = reason === 'SPL' ? ': the price limit (sqrt_price_limit) cannot be met' : '';
      throw new Error(`The swap would fail as things are (${reason}${meaning}): the swap was not signed.`);
    }
    // exactInputSingle returns the amount; multicall, the list of what its calls returned (the swap's first)
    let word = value.slice(0, 64);
    if (multicall) {
      const at = (position: number) => Number(BigInt(`0x${value.slice(position * 2, position * 2 + 64) || '0'}`));
      const list = at(0);
      const first = list + 32 + at(list + 32);
      word = at(list) >= 1 && at(first) >= 32 ? value.slice((first + 32) * 2, (first + 64) * 2) : '';
    }
    // (one word for the swap alone; anything else is no amount)
    if (word.length !== 64 || (!multicall && value.length !== 64)) throw new Error('The node\'s answer to the simulated swap could not be read: the swap was not signed. Try again.');
    const out = BigInt(`0x${word}`);
    if (out === 0n) throw new Error('The swap would deliver nothing as things are: the swap was not signed.');
    return out;
  }

  private getWtrxAddress(): string {
    return this.config.wtrxAddress || this.swapConstants.wtrx;
  }
}
