/** GasFree capability. Not wired up at the moment: the server does not register it. */

import type {
  GasFreeCapability,
  GasFreeAccountInfo,
  GasFreeTransactionParams,
  GasFreeTransactionList,
  GasFreeSendParams,
  GasFreeTxResult,
} from '@tronlink/tronlink-mcp-core';
import type { Wallet } from '../wallet.js';
import { assertTronAddress } from './tron-crypto.js';
import { fetchWithTimeout } from './http.js';

export interface GasFreeConfig {
  /**
   * GasFree API base URL
   * 主网: https://open.gasfree.io/tron/
   * Nile: https://open-test.gasfree.io/nile/
   */
  baseUrl: string;
  /** Wallet whose selected account is used when no address is given */
  wallet: Wallet;
  /** GasFree API Key（申请: https://developer.gasfree.io） */
  apiKey?: string;
  /** GasFree API Secret */
  apiSecret?: string;
}

export class TronLinkGasFreeCapability implements GasFreeCapability {
  private config: GasFreeConfig;
  private wallet: Wallet;

  constructor(config: GasFreeConfig) {
    // Paths are appended to the base URL, which ends in the network segment ("…/nile/")
    const baseUrl = config.baseUrl.trim();
    this.config = { ...config, baseUrl: baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/` };
    this.wallet = config.wallet;
  }

  private async apiGet(path: string): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.config.apiKey) {
      headers['X-API-KEY'] = this.config.apiKey;
    }
    if (this.config.apiSecret) {
      headers['X-API-SECRET'] = this.config.apiSecret;
    }

    const url = `${this.config.baseUrl}${path}`;
    const resp = await fetchWithTimeout(`GasFree GET ${path}`, url, { headers });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`GasFree GET ${path} → ${resp.status}: ${text || resp.statusText}`);
    }
    return resp.json();
  }

  async getAccount(address?: string): Promise<GasFreeAccountInfo> {
    if (address) assertTronAddress('address', address);
    const addr = address || (await this.wallet.getAddress());

    // Fetch supported tokens and account info in parallel
    const [tokenData, accountData] = await Promise.all([
      this.apiGet('api/v1/config/token/all'),
      this.apiGet(`api/v1/address/${addr}`),
    ]);

    const supportedTokens = (tokenData.data ?? tokenData ?? []).map((t: any) => ({
      contract_address: t.contract_address ?? t.contractAddress ?? t.tokenAddress ?? '',
      symbol: t.symbol ?? '',
      name: t.name ?? '',
      decimals: t.decimals ?? 0,
      max_amount_per_tx: String(t.max_amount_per_tx ?? t.maxAmountPerTx ?? '0'),
      daily_limit: String(t.daily_limit ?? t.dailyLimit ?? '0'),
      daily_used: String(t.daily_used ?? t.dailyUsed ?? '0'),
    }));

    const isEligible = accountData.data?.status === 'active' ||
      accountData.data?.is_eligible === true ||
      !!accountData.data?.address;

    return {
      address: addr,
      is_eligible: isEligible,
      supported_tokens: supportedTokens,
      daily_quota_remaining: accountData.data?.daily_quota_remaining ??
        accountData.data?.dailyQuotaRemaining ?? 0,
      total_tx_count: accountData.data?.total_tx_count ??
        accountData.data?.totalTxCount ??
        accountData.data?.nonce ?? 0,
    };
  }

  async getTransactions(params: GasFreeTransactionParams): Promise<GasFreeTransactionList> {
    if (params.address) assertTronAddress('address', params.address);
    const addr = params.address || (await this.wallet.getAddress());
    const limit = params.limit ?? 20;
    const offset = params.offset ?? 0;
    const status = params.status ?? 'all';
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit: must be a whole number between 1 and 100.');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset: must be a whole number of 0 or more.');
    if (!['pending', 'success', 'failed', 'all'].includes(status)) throw new Error(`Invalid status: ${JSON.stringify(status)}.`);

    const queryParts: string[] = [
      `limit=${limit}`,
      `offset=${offset}`,
    ];
    if (status !== 'all') {
      queryParts.push(`status=${status}`);
    }

    const qs = queryParts.join('&');
    const data = await this.apiGet(`api/v1/transactions/${addr}?${qs}`);

    return {
      address: addr,
      total: data.data?.total ?? 0,
      transactions: (data.data?.transactions ?? data.data?.list ?? []).map((tx: any) => ({
        tx_id: tx.tx_id ?? tx.txId ?? tx.transactionId ?? tx.hash ?? '',
        from: tx.from ?? tx.fromAddress ?? '',
        to: tx.to ?? tx.toAddress ?? '',
        token_address: tx.token_address ?? tx.tokenAddress ?? '',
        token_symbol: tx.token_symbol ?? tx.tokenSymbol ?? '',
        amount: String(tx.amount ?? '0'),
        status: tx.status ?? 'unknown',
        created_at: tx.created_at ?? tx.createdAt ?? '',
        completed_at: tx.completed_at ?? tx.completedAt ?? undefined,
        error: tx.error ?? undefined,
      })),
    };
  }

  /**
   * GasFree submits a transfer authorized by a TIP-712 permit signed by the
   * user, which this server does not produce yet — an unsigned submission
   * would only be rejected by the service.
   */
  async send(_params: GasFreeSendParams): Promise<GasFreeTxResult> {
    throw new Error('GasFree transfers are not supported yet.');
  }
}
