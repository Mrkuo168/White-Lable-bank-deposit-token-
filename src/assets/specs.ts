import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContractImpl, ContractSpec, SpecId } from "../ports/contract-spec.js";
import type { LedgerFamily } from "../ports/ledger.js";

/**
 * L2 資產與合約 — the contract specification catalogue (SA/SD v4 slide 23)
 * and the implementation registry (ContractImpl per ledger family).
 *
 * PwC four groups: TOKEN, IDENTITY, SETTLEMENT (escrow / DvP), GOVERNANCE;
 * plus GL1 POLICY_WRAPPER and the application contracts used by the 17
 * scenarios. Roles follow the five-power split (MINTER / BURNER / FREEZER /
 * PAUSER / UPGRADER), each bound to its own key tier in the key pillar.
 */

export const SPECS: ContractSpec[] = [
  {
    specId: "TOKEN", group: "TOKEN", version: "1.0.0", title: "存款代幣（數位貨幣）",
    roles: ["MINTER", "BURNER", "FREEZER", "PAUSER", "UPGRADER"],
    calls: [
      { name: "mint", role: "MINTER", preconditions: ["not paused", "receiver allowlisted", "supply + amount ≤ cap"] },
      { name: "burn", role: "BURNER", preconditions: ["not paused", "holder not frozen", "balance ≥ amount"] },
      { name: "transfer", role: "PARTY", preconditions: ["not paused", "sender not frozen", "receiver allowlisted"] },
      { name: "pause", role: "PAUSER", preconditions: [] },
      { name: "upgrade", role: "UPGRADER", preconditions: ["timelock 48h elapsed"] },
    ],
    events: [{ name: "Transfer", fields: ["from", "to", "amount"] }],
    invariants: ["Σ balances = supply", "supply ≤ cap", "supply(deposit token, bank, ccy) = core token reserve(bank, ccy)"],
    requiredCapabilities: ["TOKEN_BASIC"],
    goldenTests: [
      { name: "mint by MINTER only", given: "T1r key signs MINT", expect: "REJECTED BAD_SIGNATURE (wrong role key)" },
      { name: "receiver must be allowlisted", scenario: "01", given: "MINT to non-allowlisted wallet", expect: "REJECTED NOT_ALLOWLISTED" },
      { name: "reserve invariant", scenario: "10", given: "mint after maker+checker", expect: "supply = token reserve" },
    ],
  },
  {
    specId: "IDENTITY", group: "IDENTITY", version: "1.0.0", title: "身分與白名單（鏈上憑證）",
    roles: ["FREEZER"],
    calls: [
      { name: "allow", role: "FREEZER", preconditions: ["off-chain credential issued by compliance pillar"] },
      { name: "disallow", role: "FREEZER", preconditions: [] },
      { name: "freeze", role: "FREEZER", preconditions: ["court order or AML alert recorded"] },
    ],
    events: [{ name: "Allowlisted", fields: ["account", "until", "perTxLimit"] }],
    invariants: ["no personal data on-chain: only account, expiry, per-tx limit"],
    requiredCapabilities: ["ALLOWLIST_ONCHAIN"],
    goldenTests: [{ name: "revoked credential blocks receipt", scenario: "01", given: "disallow then transfer", expect: "REJECTED NOT_ALLOWLISTED" }],
  },
  {
    specId: "ESCROW", group: "SETTLEMENT", version: "1.0.0", title: "圈存與條件式交割",
    roles: [],
    calls: [
      { name: "fund", role: "PARTY", preconditions: ["≥1 condition", "deadline in future"] },
      { name: "release", role: "ANY", preconditions: ["all conditions attested by their attesters"] },
      { name: "refund", role: "ANY", preconditions: ["deadline passed", "not released"] },
    ],
    events: [{ name: "ConditionMet", fields: ["condition", "by"] }, { name: "Released", fields: ["payee", "amount"] }],
    invariants: ["escrow balance = funded amount until release/refund", "release and refund are mutually exclusive"],
    requiredCapabilities: ["CONTRACT_ESCROW"],
    goldenTests: [
      { name: "release after conditions", scenario: "16", given: "all attested", expect: "payee receives amount" },
      { name: "refund after deadline", scenario: "02", given: "deadline passed", expect: "payer refunded" },
    ],
  },
  {
    specId: "SWAP", group: "SETTLEMENT", version: "1.0.0", title: "原子交換（DvP／PvP）",
    roles: [],
    calls: [
      { name: "deposit", role: "PARTY", preconditions: ["leg not yet deposited"] },
      { name: "settle", role: "ANY", preconditions: ["all legs deposited"] },
      { name: "unwind", role: "ANY", preconditions: ["deadline passed"] },
    ],
    events: [{ name: "Settled", fields: ["legs"] }],
    invariants: ["all legs move in one ledger transaction or none"],
    requiredCapabilities: ["ATOMIC_MULTI_LEG", "CONTRACT_SWAP"],
    goldenTests: [{ name: "PvP all-or-nothing", scenario: "14", given: "one leg missing", expect: "LEGS_PENDING, nothing moves" }],
  },
  {
    specId: "GOVERNANCE", group: "GOVERNANCE", version: "1.0.0", title: "治理與升級（時間鎖）",
    roles: ["PAUSER", "UPGRADER"],
    calls: [
      { name: "pause", role: "PAUSER", preconditions: ["T0e duty officers"] },
      { name: "unpause", role: "UPGRADER", preconditions: ["T0 ceremony", "timelock"] },
    ],
    events: [{ name: "Paused", fields: ["by"] }],
    invariants: ["unpause only through T0 + timelock (AdminTimelock 48h on EVM, riskControl co-signer on Daml)"],
    requiredCapabilities: ["TOKEN_BASIC"],
    goldenTests: [{ name: "paused token refuses mint", given: "pause then mint", expect: "REJECTED PAUSED" }],
  },
  {
    specId: "POLICY_WRAPPER", group: "POLICY", version: "0.1.0", title: "GL1 policy wrapper（與代幣分離的合規合約）",
    roles: ["FREEZER"],
    calls: [{ name: "check", role: "ANY", preconditions: ["compliance proof (ruleDecisionHash) attached"] }],
    events: [{ name: "PolicyChecked", fields: ["intentId", "ruleDecisionHash"] }],
    invariants: ["token contract unchanged when a jurisdiction's policy changes"],
    requiredCapabilities: ["POLICY_WRAPPER"],
    goldenTests: [],
  },
  {
    specId: "MANDATE", group: "APPLICATION", version: "1.0.0", title: "授權扣款（AI 代理）",
    roles: [], calls: [{ name: "pay", role: "OPERATOR", preconditions: ["agent matches", "purpose in mandate", "per-tx and total caps", "not expired"] }],
    events: [{ name: "Authorized", fields: ["payee", "amount", "purpose"] }],
    invariants: ["spent ≤ totalCap"], requiredCapabilities: ["CONTRACT_MANDATE"],
    goldenTests: [{ name: "drift refused", scenario: "06", given: "purpose outside mandate", expect: "MANDATE_REFUSED" }],
  },
  {
    specId: "COLLATERAL", group: "APPLICATION", version: "1.0.0", title: "擔保品管理",
    roles: [], calls: [
      { name: "topUp", role: "PARTY", preconditions: [] },
      { name: "returnExcess", role: "OPERATOR", preconditions: ["value − requirement ≥ units × price × (1 − haircut)"] },
      { name: "liquidate", role: "OPERATOR", preconditions: ["default event"] },
    ],
    events: [{ name: "Revalued", fields: ["price", "value", "action"] }],
    invariants: ["value after haircut ≥ requirement, else margin call"], requiredCapabilities: ["CONTRACT_COLLATERAL"],
    goldenTests: [{ name: "margin call", scenario: "15", given: "price drop", expect: "CALL with units" }],
  },
  {
    specId: "LOAN", group: "APPLICATION", version: "1.0.0", title: "放款（撥付即鑄造）",
    roles: ["MINTER", "BURNER"], calls: [{ name: "disburse", role: "MINTER", preconditions: ["credit decision ok"] }, { name: "repay", role: "BURNER", preconditions: ["amount ≤ outstanding"] }],
    events: [{ name: "Repaid", fields: ["amount"] }], invariants: ["outstanding ≥ 0"], requiredCapabilities: ["TOKEN_BASIC"],
    goldenTests: [{ name: "overpay refused", scenario: "04", given: "repay > outstanding", expect: "OVERPAY" }],
  },
  {
    specId: "RECEIVABLE", group: "APPLICATION", version: "1.0.0", title: "應收憑證（可拆分）",
    roles: ["MINTER", "BURNER"], calls: [{ name: "pledge", role: "PARTY", preconditions: ["units ≤ held − pledged"] }, { name: "settle", role: "OPERATOR", preconditions: ["maturity"] }],
    events: [{ name: "Pledged", fields: ["holder", "units"] }], invariants: ["no double financing"], requiredCapabilities: ["ATOMIC_MULTI_LEG"],
    goldenTests: [{ name: "double financing refused", scenario: "17", given: "pledge twice", expect: "DOUBLE_FINANCING" }],
  },
  {
    specId: "FISC_TEMPLATE", group: "SETTLEMENT", version: "0.0.0", title: "財金標準合約範本（外部，只登錄）",
    roles: [], calls: [], events: [], invariants: ["owned by FISC; bank does not modify (D-11 pending)"], requiredCapabilities: ["TOKEN_BASIC"], goldenTests: [],
  },
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Implementations per ledger family. Status is honest: what exists in this repo today. */
const IMPLS: ContractImpl[] = [
  ...(["TOKEN", "IDENTITY", "ESCROW", "SWAP", "GOVERNANCE", "POLICY_WRAPPER", "MANDATE", "COLLATERAL", "LOAN", "RECEIVABLE"] as SpecId[]).map(
    (specId): ContractImpl => ({ specId, version: SPECS.find((s) => s.specId === specId)!.version, ledgerFamily: "SIM", artifact: specId === "TOKEN" || specId === "IDENTITY" || specId === "GOVERNANCE" || specId === "POLICY_WRAPPER" ? "src/infra/sim/simLedgerAdapter.ts" : "src/assets/reference/contracts.ts", owner: "BANK", status: "REFERENCE" }),
  ),
  { specId: "TOKEN", version: "1.0.0", ledgerFamily: "EVM", artifact: "contracts/DepositTokenV2.sol", owner: "BANK", status: "IMPLEMENTED", auditReportId: "pending" },
  { specId: "IDENTITY", version: "1.0.0", ledgerFamily: "EVM", artifact: "contracts/DepositTokenV2.sol", owner: "BANK", status: "IMPLEMENTED", auditReportId: "pending" },
  { specId: "GOVERNANCE", version: "1.0.0", ledgerFamily: "EVM", artifact: "contracts/AdminTimelock.sol", owner: "BANK", status: "IMPLEMENTED", auditReportId: "docs/SMART-CONTRACT-AUDIT.md" },
  { specId: "TOKEN", version: "1.0.0", ledgerFamily: "CANTON", artifact: "daml/deposit-token/daml/DepositToken/Core.daml", owner: "BANK", status: "IMPLEMENTED", auditReportId: "docs/SMART-CONTRACT-AUDIT.md" },
  { specId: "IDENTITY", version: "1.0.0", ledgerFamily: "CANTON", artifact: "daml/deposit-token/daml/DepositToken/Compliance.daml", owner: "BANK", status: "IMPLEMENTED", auditReportId: "docs/SMART-CONTRACT-AUDIT.md" },
  { specId: "ESCROW", version: "1.0.0", ledgerFamily: "CANTON", artifact: "—", owner: "BANK", status: "PLANNED" },
  { specId: "ESCROW", version: "1.0.0", ledgerFamily: "EVM", artifact: "—", owner: "BANK", status: "PLANNED" },
  { specId: "SWAP", version: "1.0.0", ledgerFamily: "CANTON", artifact: "—", owner: "BANK", status: "PLANNED" },
  { specId: "SWAP", version: "1.0.0", ledgerFamily: "EVM", artifact: "—", owner: "BANK", status: "PLANNED" },
  { specId: "FISC_TEMPLATE", version: "0.0.0", ledgerFamily: "EVM", artifact: "external (FISC)", owner: "EXTERNAL", status: "REGISTER_ONLY" },
];

export class ContractCatalog {
  readonly specs = SPECS;

  spec(id: SpecId): ContractSpec {
    const s = SPECS.find((x) => x.specId === id);
    if (!s) throw new Error(`unknown contract spec ${id}`);
    return s;
  }

  /** Implementations with artifactHash = sha256 of the source when it exists in the repo. */
  impls(filter: { specId?: SpecId; family?: LedgerFamily } = {}): ContractImpl[] {
    return IMPLS.filter((i) => (!filter.specId || i.specId === filter.specId) && (!filter.family || i.ledgerFamily === filter.family)).map((i) => ({ ...i, artifactHash: hashOf(i.artifact) }));
  }

  /** Spec ids a ledger family can run today (implemented or reference). */
  runnable(family: LedgerFamily): SpecId[] {
    return IMPLS.filter((i) => i.ledgerFamily === family && (i.status === "IMPLEMENTED" || i.status === "REFERENCE")).map((i) => i.specId);
  }
}

function hashOf(artifact: string): string | undefined {
  if (!/^[\w./-]+$/.test(artifact)) return undefined;
  try {
    return createHash("sha256").update(readFileSync(resolve(ROOT, artifact))).digest("hex");
  } catch {
    return undefined;
  }
}
