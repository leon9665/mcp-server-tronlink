/**
 * Unified wallet entry point.
 *
 * Wraps tronlink-signer: all signing happens inside the user's TronLink
 * browser wallet through a local approval page.
 *   - No private key, mnemonic, or password ever reaches this process.
 *   - Every signature is reviewed and confirmed by the user in TronLink.
 *   - The signing account is whichever account is selected in TronLink.
 *
 * All modules that need signing MUST go through this file.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { TronSigner, type TronNetwork } from 'tronlink-signer';
import { hexToAddress } from './capabilities/tron-crypto.js';

// ── Wallet interface used by capabilities ───────────────

export interface Wallet {
  /** Address of the account currently selected in TronLink (base58). */
  getAddress(): Promise<string>;
  /** Sign an unsigned transaction and return it with its signature attached. */
  signTransaction(unsignedTx: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface WalletConnection {
  address: string;
  network: string;
}

// ── Request cancellation ────────────────────────────────

const request = new AsyncLocalStorage<{ signal?: AbortSignal; answered: Array<() => void>; order: number; kept: Map<object, unknown> }>();
/** The requests made so far, counted (see `requestOrder`). */
let requests = 0;
/** The order of each request still being handled, oldest first. */
const running = new Set<number>();

/**
 * Run a tool call bound to the MCP request's abort signal.
 * If the client cancels or times out, any approval still waiting in the
 * browser is withdrawn — otherwise the user could confirm it later and a
 * transaction would be broadcast for a call the client already gave up on.
 */
export function runWithRequestSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const store = { signal, answered: [] as Array<() => void>, order: ++requests, kept: new Map<object, unknown>() };
  running.add(store.order);
  return request.run(store, fn).finally(() => {
    running.delete(store.order);
    for (const callback of store.answered) callback();
  });
}

/**
 * Call `callback` once the MCP request being handled has its answer — at once
 * outside of one. Until then its client has read nothing of what the request
 * was told (a batch goes on with its other steps before it answers).
 */
export function onRequestAnswered(callback: () => void): void {
  const store = request.getStore();
  if (store) store.answered.push(callback);
  else callback();
}

/**
 * Call `callback` once the MCP request being handled has its answer, if its
 * client reads it: not if it cancelled the request. At once outside of one.
 */
export function onRequestRead(callback: () => void): void {
  const store = request.getStore();
  if (store) store.answered.push(() => { if (!store.signal?.aborted) callback(); });
  else callback();
}

/**
 * When the MCP request being handled was made, among all of them. What a
 * request is told reaches its client with its answer: the requests made by
 * then (`requestsMade`) were sent by a client that had not read it, however
 * late they get to act on it — one waits for the wallet, a batch runs its
 * other steps first. Outside a request, each call counts as one made now.
 */
export function requestOrder(): number {
  return request.getStore()?.order ?? ++requests;
}

/**
 * What `owner` keeps for the rest of the MCP request being handled (a batch's
 * later steps see what its earlier ones kept): made by `create` on first use.
 * Outside a request, nothing is kept from one call to the next.
 */
export function keptForRequest<T>(owner: object, create: () => T): T {
  const kept = request.getStore()?.kept;
  if (!kept) return create();
  if (!kept.has(owner)) kept.set(owner, create());
  return kept.get(owner) as T;
}

/** The order of the request made last. */
export function requestsMade(): number {
  return requests;
}

/** The order of the oldest request still being handled — of the next one if none is. */
export function oldestRequestRunning(): number {
  return running.values().next().value ?? requests + 1;
}

/** Whether the MCP request being handled has been cancelled by the client. */
export function isRequestCancelled(): boolean {
  return request.getStore()?.signal?.aborted ?? false;
}

/** Call `callback` if the MCP request being handled is cancelled — at once if it already is. */
export function onRequestCancelled(callback: () => void): void {
  const signal = request.getStore()?.signal;
  if (signal?.aborted) callback();
  else signal?.addEventListener('abort', callback, { once: true });
}

// ── Helpers ─────────────────────────────────────────────

/** Wait for `promise`, but reject with CANCELLED_BY_CALLER as soon as `signal` aborts. */
function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('CANCELLED_BY_CALLER'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('CANCELLED_BY_CALLER'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

/** Map the server's network id ("tron:nile") to the signer's network name. */
function toSignerNetwork(network: string): TronNetwork {
  if (network.includes('nile')) return 'nile';
  if (network.includes('shasta')) return 'shasta';
  return 'mainnet';
}

function isWalletChanged(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('WALLET_CHANGED');
}

/** TronLink reports its own signing failures with the same message as a user rejection. */
function isDeclined(err: unknown): boolean {
  return err instanceof Error && /declined by user|USER_REJECTED/i.test(err.message);
}

/** Read the owner address (base58) the transaction was built for, if present. */
function getOwnerAddress(tx: Record<string, unknown>): string | undefined {
  const rawData = tx.raw_data as { contract?: Array<{ parameter?: { value?: { owner_address?: unknown } } }> } | undefined;
  const owner = rawData?.contract?.[0]?.parameter?.value?.owner_address;
  if (typeof owner !== 'string' || !owner) return undefined;
  return owner.startsWith('T') ? owner : hexToAddress(owner);
}

/**
 * Create the signer with its defaults tied to this server's network.
 * tronlink-signer reads TRON_NETWORK from the environment and refuses to
 * start on an unknown value; this server passes the network explicitly on
 * every call, so an unrelated TRON_NETWORK must neither override nor break it.
 */
export function createSigner(network: TronNetwork): TronSigner {
  const previous = process.env.TRON_NETWORK;
  process.env.TRON_NETWORK = network;
  try {
    return new TronSigner();
  } finally {
    if (previous === undefined) delete process.env.TRON_NETWORK;
    else process.env.TRON_NETWORK = previous;
  }
}

const CONNECT_ATTEMPTS = 4;
const CONNECT_RETRY_DELAY_MS = 1500;

/**
 * How long to wait for TronLink to answer a connect request. Connecting needs
 * no review, so a missing answer almost always means there is no browser, no
 * TronLink, or a locked wallet — fail with a clear message instead of waiting
 * out the signer's 5-minute request timeout.
 */
const CONNECT_TIMEOUT_MS = 60 * 1000;

/**
 * How long a signature request waits for the user's confirmation before the
 * server withdraws it from the approval page. tronlink-signer gives up after
 * 5 minutes on its own; a shorter limit can be configured so the server
 * withdraws the request before an MCP client with a shorter tool timeout
 * gives up — a client that stops waiting without telling the server would
 * otherwise leave a request that could still be confirmed later.
 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5 * 60 * 1000;

// ── TronLink wallet ─────────────────────────────────────

export class TronLinkWallet implements Wallet {
  private readonly network: TronNetwork;
  private readonly logger?: (msg: string) => void;
  private readonly connectTimeoutMs: number;
  private readonly confirmTimeoutMs: number;
  private signer: TronSigner | undefined;
  private startPromise: Promise<TronSigner> | null = null;
  private connecting: Promise<WalletConnection> | null = null;

  constructor(
    network: string,
    logger?: (msg: string) => void,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
  ) {
    this.network = toSignerNetwork(network);
    this.logger = logger;
    this.connectTimeoutMs = connectTimeoutMs;
    this.confirmTimeoutMs = confirmTimeoutMs;
  }

  /** Start the local approval server on first use (not at server startup). */
  private ensureStarted(): Promise<TronSigner> {
    if (!this.startPromise) {
      this.startPromise = (async () => {
        const signer = createSigner(this.network);
        // The signer forgets the connected account itself in both cases, so
        // the next call reads it from TronLink again.
        signer.onWalletChanged = (reason) => {
          this.logger?.(`TronLink wallet changed (${reason})`);
        };
        signer.onBrowserDisconnect = () => {
          this.logger?.('TronLink approval page closed');
        };
        await signer.start();
        this.signer = signer;
        return signer;
      })();
      // If startup fails, allow the next call to retry
      this.startPromise.catch(() => { this.startPromise = null; });
    }
    return this.startPromise;
  }

  /**
   * Connect to TronLink and return the selected account.
   * Opens the approval page in the browser on first use; completes without
   * interaction when the page is still open and already connected.
   */
  async connect(): Promise<WalletConnection> {
    // Concurrent callers share one connect request. It runs outside any
    // caller's cancellation, so one caller giving up cannot fail the others;
    // each caller still stops waiting when its own request is cancelled.
    if (!this.connecting) {
      this.connecting = request.exit(() => this.connectOnce());
      const done = () => { this.connecting = null; };
      this.connecting.then(done, done);
    }
    return untilCancelled(this.connecting, request.getStore()?.signal);
  }

  private async connectOnce(): Promise<WalletConnection> {
    const signer = await this.ensureStarted();

    const timeout = AbortSignal.timeout(this.connectTimeoutMs);

    // TronLink reports its first accountsChanged (unlock / site authorization)
    // as a wallet change, which rejects the pending connect — retry.
    let result: WalletConnection | undefined;
    for (let attempt = 1; !result; attempt++) {
      try {
        result = await signer.connectWallet(this.network, { signal: timeout });
      } catch (err) {
        if (timeout.aborted) {
          throw new Error(
            `TronLink did not respond within ${this.connectTimeoutMs / 1000} seconds. ` +
            'Make sure the TronLink extension is installed and unlocked in your default browser and that ' +
            'no other request is waiting on the approval page, then try again.',
          );
        }
        if (isWalletChanged(err) && attempt < CONNECT_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAY_MS));
          continue;
        }
        if (isWalletChanged(err)) throw err;
        // e.g. no default browser could be opened
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Could not connect to TronLink (${detail}). ` +
          'Make sure a default browser with the TronLink extension can be opened on this machine.',
        );
      }
    }
    return result;
  }

  async getAddress(): Promise<string> {
    const connected = this.signer?.getConnectedWallet();
    if (connected && connected.network === this.network) return connected.address;
    return (await this.connect()).address;
  }

  async signTransaction(unsignedTx: Record<string, unknown>): Promise<Record<string, unknown>> {
    // The transaction was built for a specific owner — make sure TronLink is
    // still on that account before asking the user to confirm. The known
    // account is dropped whenever TronLink reports a change or the approval
    // page closes, so this only asks TronLink again when it has to (a connect
    // request would otherwise queue behind another pending confirmation).
    const owner = getOwnerAddress(unsignedTx);
    const current = await this.getAddress();
    if (owner && owner !== current) {
      throw new Error(
        `TronLink account changed: transaction was built for ${owner} but the selected account is ${current}. ` +
        'Retry the operation.',
      );
    }

    const signer = await this.ensureStarted();
    const timeout = AbortSignal.timeout(this.confirmTimeoutMs);
    const callerSignal = request.getStore()?.signal;
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    let signed: Record<string, unknown>;
    try {
      ({ signedTransaction: signed } = await signer.signTransaction(unsignedTx, this.network, false, { signal }));
    } catch (err) {
      if (timeout.aborted && !callerSignal?.aborted) {
        throw new Error(
          `Transaction was not confirmed in TronLink within ${this.confirmTimeoutMs / 1000} seconds ` +
          'and was withdrawn from the approval page; nothing was signed or broadcast.',
        );
      }
      if (isWalletChanged(err)) {
        throw new Error('TronLink account or network changed while waiting for confirmation. Retry the operation.');
      }
      if (isDeclined(err)) {
        throw new Error(
          'Transaction was not signed: it was rejected in TronLink, or TronLink could not sign it ' +
          `(${(err as Error).message}).`,
        );
      }
      throw err;
    }

    const signature = signed?.signature;
    if (!Array.isArray(signature) || signature.length === 0) {
      throw new Error('TronLink returned no signature');
    }
    if (signed.txID !== unsignedTx.txID) {
      throw new Error('TronLink returned a different transaction than the one requested');
    }

    // Keep our own transaction body; only take the signature from TronLink
    return { ...unsignedTx, signature };
  }

  /** Stop the local approval server and reject pending requests. */
  async stop(): Promise<void> {
    const starting = this.startPromise;
    this.startPromise = null;
    // A start-up still in progress would otherwise leave its server running
    const signer = this.signer ?? (await starting?.catch(() => undefined));
    this.signer = undefined;
    if (signer) await signer.stop();
  }
}
