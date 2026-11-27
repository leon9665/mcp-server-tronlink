import * as crypto from 'node:crypto';
import type { WebSocket as WsSocket } from 'ws';
import { fetchWithTimeout } from './http.js';
import { assertTronAddress } from './tron-crypto.js';
import type {
  MultiSigCapability,
  MultiSigAuthResult,
  MultiSigSubmitParams,
  MultiSigSubmitResult,
  MultiSigListParams,
  MultiSigListResult,
  MultiSigTransactionDetail,
} from '@tronlink/tronlink-mcp-core';

/** How long a multisig WebSocket may take to connect. */
const WS_CONNECT_TIMEOUT_MS = 15_000;

export interface MultiSigConfig {
  /** API base URL (e.g. https://apinile.walletadapter.org) */
  baseURL: string;
  /** Project secret ID */
  secretId: string;
  /** Project secret key (for HmacSHA256 signature) */
  secretKey: string;
  /** Channel / project name */
  channel: string;
  /** How long to wait for the WebSocket to connect (default 15 s) */
  wsConnectTimeoutMs?: number;
}

/** The service answers HTTP 200 for its own errors too: `code` 0 is the only success. */
function serviceResult<T>(body: unknown): T {
  const { code, message } = (body ?? {}) as { code?: unknown; message?: unknown };
  if (code !== 0) {
    throw new Error(`Multisig service error ${String(code)}: ${String(message ?? 'no message')}`);
  }
  return body as T;
}

function generateUUID(): string {
  return crypto.randomUUID();
}

function sortAndJoinParams(params: Record<string, string | number>): string {
  const keys = Object.keys(params).sort();
  return keys.map((key) => `${key}=${params[key]}`).join('&');
}

function generateSign(message: string, secret: string): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(message);
  return hmac.digest('base64');
}

function generateAuthParams(
  method: string,
  path: string,
  address: string,
  channel: string,
  secretId: string,
  secretKey: string,
): Record<string, string | number> {
  const params: Record<string, string | number> = {
    address,
    channel,
    secret_id: secretId,
    sign_version: 'v1',
    ts: Date.now(),
    uuid: generateUUID(),
  };

  const queryString = sortAndJoinParams(params);
  const signString = `${method}${path}?${queryString}`;
  const sign = generateSign(signString, secretKey);

  return { ...params, sign };
}

/**
 * TronLink Multi-Signature capability implementation.
 * Wraps the TRON multi-signature service API (REST + WebSocket).
 */
export class TronLinkMultiSigCapability implements MultiSigCapability {
  private config: MultiSigConfig;
  private ws: WsSocket | undefined;
  private wsConnected = false;

  constructor(config: MultiSigConfig) {
    this.config = config;
  }

  // ── Multisig Service API (walletadapter.org) ────────────

  async queryAuth(address: string): Promise<MultiSigAuthResult> {
    assertTronAddress('address', address);
    const path = '/multi/auth';
    const authParams = generateAuthParams(
      'GET', path, address,
      this.config.channel, this.config.secretId, this.config.secretKey,
    );

    const qs = Object.entries({ address, ...authParams })
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');

    const resp = await fetchWithTimeout(`Multisig service GET ${path}`, `${this.config.baseURL}${path}?${qs}`);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
    }
    return serviceResult<MultiSigAuthResult>(await resp.json());
  }

  async submitTransaction(params: MultiSigSubmitParams): Promise<MultiSigSubmitResult> {
    assertTronAddress('address', params.address);
    const path = '/multi/transaction';
    const authParams = generateAuthParams(
      'POST', path, params.address,
      this.config.channel, this.config.secretId, this.config.secretKey,
    );

    const qs = Object.entries(authParams)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');

    // The service keeps the transaction for signing until expire_time: no
    // longer than the transaction itself can be broadcast (its own
    // expiration) — its signers would be collecting signatures for nothing.
    // Without one of its own, 24 hours
    const given = (params.transaction as { raw_data?: { expiration?: unknown } } | undefined)?.raw_data?.expiration;
    const ownExpiration = Number(given);
    // (0, a negative time or anything else that is no time ahead: expired too)
    if (given !== undefined && !(ownExpiration > Date.now())) {
      throw new Error(
        `The transaction expired at ${Number.isFinite(ownExpiration) && Math.abs(ownExpiration) < 8.64e15 ? new Date(ownExpiration).toISOString() : JSON.stringify(given)}: it can no longer be broadcast, so it was not submitted for signing. Create it anew.`,
      );
    }
    // (a time that has passed would hand the service a transaction it no longer shows to its signers)
    if (params.expire_time !== undefined && !(Number(params.expire_time) > Date.now())) {
      throw new Error(
        `expire_time ${JSON.stringify(params.expire_time)} has passed already (it is a time in milliseconds): the transaction was not submitted for signing. ` +
        'Leave it out to keep the transaction for as long as it can be broadcast.',
      );
    }
    const asked = params.expire_time ?? (ownExpiration > 0 ? ownExpiration : Date.now() + 24 * 60 * 60 * 1000);
    const body = {
      ...params,
      expire_time: ownExpiration > 0 ? Math.min(asked, ownExpiration) : asked,
    };

    const resp = await fetchWithTimeout(`Multisig service POST ${path}`, `${this.config.baseURL}${path}?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
    }
    return serviceResult<MultiSigSubmitResult>(await resp.json());
  }

  async queryTransactionList(params: MultiSigListParams): Promise<MultiSigListResult> {
    assertTronAddress('address', params.address);
    const path = '/multi/list';
    const authParams = generateAuthParams(
      'GET', path, params.address,
      this.config.channel, this.config.secretId, this.config.secretKey,
    );

    const allParams: Record<string, string | number | boolean> = {
      address: params.address,
      start: params.start,
      limit: params.limit,
      state: params.state,
      ...authParams,
    };
    if (params.is_sign !== undefined) {
      allParams.is_sign = params.is_sign;
    }

    const qs = Object.entries(allParams)
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');

    const resp = await fetchWithTimeout(`Multisig service GET ${path}`, `${this.config.baseURL}${path}?${qs}`);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
    }
    return serviceResult<MultiSigListResult>(await resp.json());
  }

  async connectWebSocket(
    address: string,
    onTransaction: (tx: MultiSigTransactionDetail | MultiSigTransactionDetail[]) => void,
  ): Promise<void> {
    assertTronAddress('address', address);
    // Dynamic import of ws for Node.js
    const { default: WebSocket } = await import('ws');

    // Replace any previous connection — including one that is still connecting,
    // which would otherwise be left open with nothing referring to it
    this.disconnectWebSocket();

    const timeoutMs = this.config.wsConnectTimeoutMs ?? WS_CONNECT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const wsUrl = this.config.baseURL.replace(/^http/, 'ws') + '/multi/socket';
      const authParams = generateAuthParams(
        'GET', '/multi/socket', address,
        this.config.channel, this.config.secretId, this.config.secretKey,
      );

      const qs = Object.entries(authParams)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join('&');

      const fullUrl = `${wsUrl}?${qs}`;
      const ws = new WebSocket(fullUrl, { handshakeTimeout: timeoutMs });
      this.ws = ws;

      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.ws === ws) {
          this.ws = undefined;
          this.wsConnected = false;
        }
        ws.terminate();
        reject(err);
      };
      // Also covers a stalled DNS lookup, which the handshake timeout does not
      const timer = setTimeout(
        () => fail(new Error(`Multisig WebSocket did not connect within ${timeoutMs / 1000} seconds`)),
        timeoutMs,
      );

      ws.on('open', () => {
        if (this.ws !== ws) {
          fail(new Error('Multisig WebSocket was replaced by a newer connection'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        ws.send(JSON.stringify({ address, version: 'v1' }));
        this.wsConnected = true;
        resolve();
      });

      ws.on('message', (data: Buffer | string) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (Array.isArray(parsed) || (typeof parsed === 'object' && parsed !== null)) {
            onTransaction(parsed as MultiSigTransactionDetail | MultiSigTransactionDetail[]);
          }
        } catch {
          // ignore non-JSON messages
        }
      });

      ws.on('error', (err: Error) => {
        if (!settled) fail(err);
        else if (this.ws === ws) this.wsConnected = false;
      });

      // Events of a socket that has since been replaced must not touch the
      // state of the current one
      ws.on('close', () => {
        if (!settled) {
          fail(new Error('Multisig WebSocket closed before it connected'));
        } else if (this.ws === ws) {
          this.ws = undefined;
          this.wsConnected = false;
        }
      });
    });
  }

  disconnectWebSocket(): void {
    const ws = this.ws;
    this.ws = undefined;
    this.wsConnected = false;
    ws?.close();
  }

  isWebSocketConnected(): boolean {
    return this.wsConnected;
  }
}
