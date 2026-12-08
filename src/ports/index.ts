/**
 * Ports of the v4 architecture (SA/SD v4, D-14):
 *   L1 基礎設施      LedgerPort       (ledger.ts)
 *   L2 資產與合約    ContractSpec     (contract-spec.ts)
 *   L3 營運平台      LedgerIntent     (intent.ts) — CSI v2
 *   支柱 K           CustodyPort      (custody.ts)
 *   支柱 A           CoreBankingPort  (core-banking.ts)
 *   支柱 C           CompliancePort   (compliance.ts)
 * Dependency rules: .dependency-cruiser.cjs.
 */
export * from "./intent.js";
export * from "./ledger.js";
export * from "./contract-spec.js";
export * from "./custody.js";
export * from "./core-banking.js";
export * from "./compliance.js";
