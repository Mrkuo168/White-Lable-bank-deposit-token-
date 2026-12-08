import { AuditLog } from "../audit/auditLog.js";
import { decimal, intentHash, IntentLeg, IntentType, LedgerIntent, uuidv7 } from "../ports/intent.js";
import { ContractRole, FinalityEvent, KeyBinding, LedgerDescriptor, LedgerPort, LedgerRefusal, RejectReason, Signature } from "../ports/ledger.js";
import { ApprovalProvider, CustodyPort, CustodyRefusal, KeyTier } from "../ports/custody.js";
import type { CompliancePort } from "../ports/compliance.js";
import type { ContractCall } from "../ports/intent.js";
import { HttpError } from "../util.js";
import { LedgerTx, LedgerView, SYSTEM_KINDS } from "./ledgerView.js";

/**
 * L3 營運平台 — 意圖協調器 (Intent Orchestrator), SA/SD v4 slides 16–19.
 *
 * The ONLY component that holds both LedgerPort (L1) and CustodyPort (key
 * pillar); also the only caller of the compliance pillar for intents
 * (enforced by .dependency-cruiser.cjs). Every token movement runs:
 *
 *   1 build LedgerIntent (CSI v2, decimal strings, UUIDv7)
 *   2 compliance screen → ruleDecisionHash goes into the intent
 *   3 L1 prepare → unsigned chain payload + signer keyRefs
 *   4 approvals from L4 devices over intentHash (FIDO2 stand-in)
 *   5 key pillar sign: gate 1 approvals, gate 2 notarisation, gate 3 policy
 *   6 L1 submit (idempotent on intentId) → track → FINAL
 *   7 event listener projects the ledger events; audit entry with receipts
 *
 * Fail-closed (P8): any refusal stops the intent; nothing is retried on
 * another ledger. Refusals keep stable HTTP codes for the applications.
 */

export interface DraftIntent {
  type: IntentType;
  asset: string;
  legs: Array<{ from?: string; to?: string; amount: number; asset?: string }>;
  contract?: ContractCall;
  memo: string;
  businessRef?: string;
  scenario?: string;
  maker?: string;
  checker?: string;
  requiredCapabilities?: string[];
}

export interface ExecResult {
  intent: LedgerIntent;
  intentHash: string;
  txs: LedgerTx[];
  receipts: string[];
  final: FinalityEvent;
}

const REASON_STATUS: Partial<Record<RejectReason, [number, string]>> = {
  NOT_ALLOWLISTED: [403, "NOT_ALLOWLISTED"],
  INSUFFICIENT_BALANCE: [422, "INSUFFICIENT_BALANCE"],
  PAUSED: [409, "LEDGER_PAUSED"],
  FROZEN: [409, "FROZEN"],
  SUPPLY_CAP: [409, "SUPPLY_CAP"],
  BAD_SIGNATURE: [502, "LEDGER_BAD_SIGNATURE"],
  CAPABILITY_MISSING: [422, "CAPABILITY_MISSING"],
  UNKNOWN_ASSET: [404, "UNKNOWN_ASSET"],
  UNKNOWN_ACCOUNT: [404, "UNKNOWN_WALLET"],
  INVALID_INTENT: [422, "INVALID_INTENT"],
  EXPIRED: [504, "LEDGER_EXPIRED"],
};

export class LedgerFailure extends HttpError {
  constructor(status: number, code: string, message: string, readonly definite: boolean) {
    super(status, code, message);
  }
}

/** The ports only the orchestrator may hold (P1). Supplied by the composition root. */
export interface OrchestratorPorts {
  ledger: LedgerPort;
  custody: CustodyPort;
  compliance: CompliancePort;
  approvals: ApprovalProvider;
}

export type { ContractRole, KeyTier };

export class IntentOrchestrator {
  private seq = 0;
  private readonly keyBindings = new Map<string, KeyBinding>();

  constructor(
    private readonly deps: OrchestratorPorts & {
      view: LedgerView;
      audit: AuditLog;
      clock: () => Date;
      ttlMs?: number;
    },
  ) {}

  get ledgerId(): string {
    return this.deps.ledger.describe().ledgerId;
  }

  describe(): LedgerDescriptor {
    return this.deps.ledger.describe();
  }

  // --- provisioning (key ceremony + L1 binding); only here do ledger and custody meet ---

  async provisionKey(keyRef: string, tier: KeyTier, backend: "HSM" | "MPC"): Promise<void> {
    const k = await this.deps.custody.createKey({ keyRef, tier, algo: "ED25519", backend, policyId: `POL-${tier}` });
    this.keyBindings.set(keyRef, { keyRef, publicKey: k.publicKey, algo: "ED25519" });
  }

  private key(ref: string): KeyBinding {
    const k = this.keyBindings.get(ref);
    if (!k) throw new Error(`key ${ref} not created`);
    return k;
  }

  /** Binds an asset with its five-power role keys (by keyRef). */
  async bindAsset(a: { asset: string; scale: number; allowlisted: boolean; roles: Partial<Record<ContractRole, string>>; metadata?: Record<string, string> }): Promise<void> {
    const roles: Partial<Record<ContractRole, KeyBinding>> = {};
    for (const [r, ref] of Object.entries(a.roles)) roles[r as ContractRole] = this.key(ref!);
    await this.deps.ledger.bindAsset({ asset: a.asset, specId: "TOKEN", version: "1.0.0", scale: a.scale, allowlisted: a.allowlisted, roles, metadata: a.metadata });
  }

  async openAccount(party: string, controllerKeyRef: string, system: boolean): Promise<void> {
    await this.deps.ledger.openAccount({ party, controller: this.key(controllerKeyRef), system });
  }

  // --- reads used by reconciliation (on-chain truth) ---

  supplyOf(asset: string): Promise<string> {
    return this.deps.ledger.supplyOf(asset);
  }

  balanceOf(party: string, asset: string): Promise<string> {
    return this.deps.ledger.balanceOf(party, asset);
  }

  async execute(d: DraftIntent): Promise<ExecResult> {
    const { ledger, custody, compliance, approvals, view, audit, clock } = this.deps;
    const now = clock();
    const legs: IntentLeg[] = d.legs.map((l) => {
      const a = view.asset(l.asset ?? d.asset);
      const leg: IntentLeg = { from: l.from ?? "", to: l.to ?? "", amount: decimal(l.amount, a.scale), scale: a.scale };
      if (l.asset && l.asset !== d.asset) leg.asset = l.asset;
      return leg;
    });
    const caps = new Set(d.requiredCapabilities ?? ["TOKEN_BASIC"]);
    if (d.legs.length > 1) caps.add("ATOMIC_MULTI_LEG");
    const intent: LedgerIntent = {
      intentId: uuidv7(now.getTime()),
      businessRef: d.businessRef ?? `INT-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${String(++this.seq).padStart(6, "0")}`,
      type: d.type,
      asset: d.asset,
      legs,
      contract: d.contract,
      valueTime: now.toISOString(),
      expiresAt: new Date(now.getTime() + (this.deps.ttlMs ?? 10 * 60_000)).toISOString(),
      ruleDecisionHash: "",
      requiredCapabilities: [...caps].sort(),
      memo: d.memo,
    };

    // 2 compliance screen (off-chain half of GL1 programmable compliance)
    const receivers = d.legs
      .filter((l) => l.to)
      .map((l) => ({ party: l.to!, system: SYSTEM_KINDS.includes(view.wallet(l.to!).kind) || !view.asset(l.asset ?? d.asset).allowlisted, amount: l.amount }));
    const screen = await compliance.screen(intent, { receivers });
    if (!screen.ok) {
      this.log(d, intent, "REFUSED", `合規支柱拒絕：${screen.reasons.join("；")}`);
      throw new LedgerFailure(403, screen.code ?? "COMPLIANCE_REFUSED", screen.reasons.join("；"), true);
    }
    intent.ruleDecisionHash = screen.decisionHash;
    const hash = intentHash(intent);

    // 3 prepare
    let payload;
    try {
      payload = await ledger.prepare(intent);
    } catch (e) {
      if (e instanceof LedgerRefusal) throw this.refused(d, intent, e.reason, e.message);
      throw e;
    }

    // 4 + 5 approvals and signatures
    const evidence = await approvals.collect(intent, hash, { maker: d.maker, checker: d.checker, keyRefs: payload.signerKeyRefs });
    const sigs: Signature[] = [];
    const receipts: string[] = [];
    for (const keyRef of payload.signerKeyRefs) {
      try {
        const r = await custody.sign({ requestId: `${intent.intentId}/${keyRef}`, keyRef, payload, intent, approvals: evidence, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt });
        sigs.push(...r.signatures);
        receipts.push(r.receiptId);
      } catch (e) {
        if (e instanceof CustodyRefusal) {
          this.log(d, intent, "REFUSED", `金鑰支柱閘門 ${e.gate} 拒絕：${e.message}`);
          throw new LedgerFailure(403, `CUSTODY_${e.code}`, e.message, true);
        }
        throw e;
      }
    }

    // 6 submit + track
    view.tag(intent.intentId, d.scenario);
    await ledger.submit(payload, sigs);
    let final: FinalityEvent | undefined;
    for await (const ev of ledger.track(intent.intentId)) final = ev;
    if (!final || final.state !== "FINAL") {
      const reason = final?.reason ?? "LEDGER_ERROR";
      const definite = final?.state === "REJECTED" || final?.state === "EXPIRED";
      throw this.refused(d, intent, reason, final?.detail ?? "no finality", definite);
    }

    // 7 project + audit
    const txs = await view.sync(intent.intentId);
    audit.append({
      actor: d.maker ?? "SYSTEM", actorName: d.maker ? undefined : "意圖協調器", role: "orchestrator",
      action: `INTENT_${d.type}`, result: "SUCCESS", target: intent.businessRef,
      amount: d.legs.reduce((s, l) => s + l.amount, 0), chain: this.ledgerId, chainRef: final.ledgerRef,
      detail: `${d.memo}｜intentHash ${hash.slice(0, 16)}…｜decision ${intent.ruleDecisionHash.slice(0, 12)}…｜receipts ${receipts.join(",")}`,
    });
    return { intent, intentHash: hash, txs, receipts, final };
  }

  private refused(d: DraftIntent, intent: LedgerIntent, reason: RejectReason, detail: string, definite = true): LedgerFailure {
    const [status, code] = REASON_STATUS[reason] ?? [502, "LEDGER_ERROR"];
    this.log(d, intent, definite ? "REJECTED" : "FAILED", `${reason}：${detail}`);
    return new LedgerFailure(status, code, `${reason}：${detail}`, definite);
  }

  private log(d: DraftIntent, intent: LedgerIntent, result: "REFUSED" | "REJECTED" | "FAILED", detail: string) {
    this.deps.audit.append({ actor: d.maker ?? "SYSTEM", role: "orchestrator", action: `INTENT_${d.type}`, result, target: intent.businessRef, chain: this.ledgerId, detail: `${d.memo}｜${detail}` });
  }
}
