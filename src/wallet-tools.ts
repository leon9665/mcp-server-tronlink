/**
 * MCP tool definitions for wallet management.
 *
 * These tools are registered alongside core tools and provide
 * runtime wallet operations: connect.
 */

import type { TronLinkWallet } from './wallet.js';

// ── Types ────────────────────────────────────────────────

interface ToolResponse {
  ok: boolean;
  meta: { timestamp: string; durationMs: number };
  result?: unknown;
  error?: { code: string; message: string };
}

export interface WalletToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<ToolResponse>;
}

// ── Helper ───────────────────────────────────────────────

function wrapHandler(
  fn: (args: Record<string, unknown>) => Promise<unknown>,
): (args: Record<string, unknown>) => Promise<ToolResponse> {
  return async (args) => {
    const start = Date.now();
    try {
      const result = await fn(args);
      return {
        ok: true,
        meta: { timestamp: new Date().toISOString(), durationMs: Date.now() - start },
        result,
      };
    } catch (err) {
      return {
        ok: false,
        meta: { timestamp: new Date().toISOString(), durationMs: Date.now() - start },
        error: {
          code: 'TL_WALLET_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  };
}

// ── Tool definitions ─────────────────────────────────────

export function getWalletToolDefinitions(
  prefix: string,
  wallet: TronLinkWallet,
): WalletToolDef[] {
  return [
    {
      name: `${prefix}_wallet_connect`,
      description:
        'Connect to the TronLink browser wallet and return the selected account address and network. ' +
        'Opens a local approval page in the browser on first use. ' +
        'The connected account signs all subsequent on-chain transactions; ' +
        'to use another account, switch it in TronLink and call this tool again.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: wrapHandler(async () => {
        const { address, network } = await wallet.connect();
        return { address, network };
      }),
    },
  ];
}
