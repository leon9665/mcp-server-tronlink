import { getFlowRegistry } from '@tronlink/tronlink-mcp-core';
// NOTE: there is deliberately no "import wallet" flow — it would pass a private
// key through the MCP call chain. Keys are only ever handled inside TronLink.
import {
  switchNetworkFlow,
  enableTestNetworksFlow,
} from './switch-network.js';
import { transferTrxFlow, transferTokenFlow } from './transfer-trx.js';
import {
  multisigQueryAuthFlow,
  multisigListTransactionsFlow,
  multisigMonitorFlow,
  multisigStopMonitorFlow,
  multisigSubmitTxFlow,
  multisigCheckFlow,
} from './multisig.js';
import {
  chainCheckBalanceFlow,
  chainTransferTrxFlow,
  chainTransferTrc20Flow,
  chainStakeFlow,
  chainUnstakeFlow,
  chainGetStakingFlow,
  chainDelegateResourceFlow,
  chainUndelegateResourceFlow,
  chainSetupMultisigFlow,
  chainCreateMultisigTxFlow,
  chainSwapV3Flow,
} from './onchain.js';

/**
 * All built-in flow recipes for TronLink MCP Server.
 */
export const builtinFlows = [
  enableTestNetworksFlow,
  switchNetworkFlow,
  transferTrxFlow,
  transferTokenFlow,
  // Multisig flows
  multisigQueryAuthFlow,
  multisigListTransactionsFlow,
  multisigMonitorFlow,
  multisigStopMonitorFlow,
  multisigSubmitTxFlow,
  multisigCheckFlow,
  // On-chain flows
  chainCheckBalanceFlow,
  chainTransferTrxFlow,
  chainTransferTrc20Flow,
  chainStakeFlow,
  chainUnstakeFlow,
  chainGetStakingFlow,
  chainDelegateResourceFlow,
  chainUndelegateResourceFlow,
  chainSetupMultisigFlow,
  chainCreateMultisigTxFlow,
  chainSwapV3Flow,
];

/**
 * Register all TronLink flow recipes with the core FlowRegistry.
 * Called during server startup.
 */
export function registerFlows(): void {
  const registry = getFlowRegistry();
  registry.registerAll(builtinFlows);
}

export {
  switchNetworkFlow,
  enableTestNetworksFlow,
  transferTrxFlow,
  transferTokenFlow,
  multisigQueryAuthFlow,
  multisigListTransactionsFlow,
  multisigMonitorFlow,
  multisigStopMonitorFlow,
  multisigSubmitTxFlow,
  multisigCheckFlow,
  chainCheckBalanceFlow,
  chainTransferTrxFlow,
  chainTransferTrc20Flow,
  chainStakeFlow,
  chainUnstakeFlow,
  chainGetStakingFlow,
  chainDelegateResourceFlow,
  chainUndelegateResourceFlow,
  chainSetupMultisigFlow,
  chainCreateMultisigTxFlow,
  chainSwapV3Flow,
};
