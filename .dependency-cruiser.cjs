/**
 * SA/SD v4 dependency rules (P1: dependencies point downward only; pillars
 * are called only by L3; only the orchestrator holds LedgerPort + CustodyPort).
 *
 *   ports      src/ports                                    contracts every layer may import
 *   L1 基礎設施  src/infra, src/chains (legacy adapters)
 *   L2 資產與合約 src/assets
 *   L3 營運平台  src/platform, src/domain, src/batch, src/notify, src/security
 *   L4 應用與通路 src/apps, src/api, src/auth, src/server.ts, web
 *   支柱 A/C/K  src/pillars
 *   shared     src/util.ts, src/config.ts, src/audit       cross-cutting, no layer
 *   roots      src/compose.ts, src/app.ts                   composition roots (may import all)
 *
 * Known legacy violations (N-01..N-03 in the code doc) are frozen in
 * .dependency-cruiser-known-violations.json; CI fails on any NEW one.
 * Regenerate the baseline only when a violation is removed:
 *   npm run deps:baseline
 */
const L1 = "^src/(infra|chains)/";
const L2 = "^src/assets/";
const L3 = "^src/(platform|domain|batch|notify|security)/";
const L4 = "^(src/(apps|api|auth)/|src/server\\.ts$|web/)";
const PILLARS = "^src/pillars/";

module.exports = {
  forbidden: [
    {
      name: "ports-are-leaves",
      comment: "Ports are pure contracts: they import only other ports and shared utilities.",
      severity: "error",
      from: { path: "^src/ports/" },
      to: { path: "^src/", pathNot: ["^src/ports/", "^src/util\\.ts$"] },
    },
    {
      name: "L1-no-upward",
      comment: "L1 adapters must not import L2/L3/L4 or pillars (they never hold keys or business rules).",
      severity: "error",
      from: { path: L1 },
      to: { path: [L2, L3, L4, PILLARS] },
    },
    {
      name: "L2-only-ports",
      comment: "L2 contracts/specs depend on ports only (ContractExecutor), never on a ledger, platform or pillar.",
      severity: "error",
      from: { path: L2 },
      to: { path: [L1, L3, L4, PILLARS] },
    },
    {
      name: "L3-no-upward",
      comment: "L3 must not import applications/channels.",
      severity: "error",
      from: { path: L3 },
      to: { path: L4 },
    },
    {
      name: "L3-no-concrete-L1-or-pillar",
      comment: "L3 reaches L1 and pillars through ports injected by the composition root.",
      severity: "error",
      from: { path: L3 },
      to: { path: [PILLARS, L1] },
    },
    {
      name: "L4-calls-L3-only",
      comment: "Applications/channels talk to L3 (and ports types), never to L1 adapters or L2 contracts directly.",
      severity: "error",
      from: { path: L4 },
      to: { path: [L1, L2] },
    },
    {
      name: "pillars-only-called-by-L3",
      comment: "Pillars (帳務/合規與身分/金鑰) are called by L3 only (P1).",
      severity: "error",
      from: { path: [L1, L2, L4], pathNot: ["^src/compose\\.ts$", "^src/app\\.ts$"] },
      to: { path: PILLARS },
    },
    {
      name: "pillars-no-layers",
      comment: "A pillar must not import a layer (it serves L3 through its port).",
      severity: "error",
      from: { path: PILLARS },
      to: { path: [L1, L2, L3, L4] },
    },
    {
      name: "only-orchestrator-holds-custody",
      comment: "Within L3 only the orchestrator may hold CustodyPort (prepare → sign → submit, P3/P4).",
      severity: "error",
      from: { path: L3, pathNot: "^src/platform/orchestrator\\.ts$" },
      to: { path: "^src/ports/custody\\.ts$" },
    },
    {
      name: "only-orchestrator-writes-ledger",
      comment: "Within L3 only the orchestrator (writes) and the ledger view (event listener) may hold LedgerPort.",
      severity: "error",
      from: { path: L3, pathNot: ["^src/platform/orchestrator\\.ts$", "^src/platform/ledgerView\\.ts$"] },
      to: { path: "^src/ports/ledger\\.ts$" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: { path: "^src/" },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: ["^dist/", "^test/", "^perf/", "^scripts/"] },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: { extensions: [".ts", ".js", ".mjs"] },
  },
};
