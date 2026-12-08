import { AuditLog } from "../audit/auditLog.js";
import { Session } from "../auth/authService.js";
import { Entitlement } from "../auth/roles.js";
import { buildSignedInstruction } from "../chains/instruction.js";
import { ChainRouter } from "../chains/router.js";
import { InstructionSigner } from "../chains/signer.js";
import { ChainKind, CHAINS, INTENT, Intent, parseChain } from "../chains/types.js";
import { HttpError, rawToTwd, twdToRaw } from "../util.js";
import { CoreBanking } from "./coreBanking.js";
import { nativeId, Wallet, WalletRegistry } from "./wallets.js";
import { SettlementRevert } from "../chains/sim/besuSim.js";
import { LedgerRejection } from "../chains/sim/cantonSim.js";
import { CsiRejected } from "../chains/verify.js";
import { LedgerApiError } from "../chains/canton/ledgerClient.js";

/** Seconds past CSI expiry before an unconfirmed instruction is treated as dead (block-time skew). */
const EXPIRY_GRACE_SECONDS = 300;

/**
 * True when the ledger (or the pre-submit CSI check) definitely refused the
 * instruction, so nothing can have settled. Timeouts, dropped connections and
 * 5xx answers are NOT definite: the transaction may still be applied.
 */
export function isDefiniteRefusal(err: unknown): boolean {
  if (err instanceof SettlementRevert || err instanceof LedgerRejection || err instanceof CsiRejected) return true;
  if (err instanceof LedgerApiError) return err.status >= 400 && err.status < 500 && ![408, 429].includes(err.status) && !err.isDuplicate;
  const code = (err as { code?: unknown } | null)?.code;
  return code === "CALL_EXCEPTION" || code === "INVALID_ARGUMENT";
}
import { ANOMALY_CHECK_IDS, AnomalyConfig, anomalyChecks, DEFAULT_ANOMALY, velocity } from "../security/anomaly.js";

export type RequestType = "MINT" | "ALLOCATE" | "TRANSFER" | "REDEEM";

export const REQUEST_LABEL: Record<RequestType, string> = {
  MINT: "鑄造",
  ALLOCATE: "總行→分行調撥",
  TRANSFER: "錢包間轉帳",
  REDEEM: "贖回",
};

const TYPE_INTENT: Record<RequestType, Intent> = {
  MINT: INTENT.MINT_ONLY,
  ALLOCATE: INTENT.BURN_AND_MINT,
  TRANSFER: INTENT.BURN_AND_MINT,
  REDEEM: INTENT.BURN_ONLY,
};

const TYPE_ENTITLEMENT: Record<RequestType, Entitlement> = {
  MINT: "REQUEST_MINT",
  ALLOCATE: "REQUEST_ALLOCATE",
  TRANSFER: "REQUEST_TRANSFER",
  REDEEM: "REQUEST_REDEEM",
};

export type RequestStatus = "PENDING_APPROVAL" | "REJECTED" | "CANCELLED" | "FUNDED" | "SUBMITTED" | "SETTLED" | "FAILED";

export interface Check {
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
}

export interface OpsRequest {
  id: string;
  type: RequestType;
  chain: ChainKind;
  fromWallet?: string;
  toWallet?: string;
  amount: number;
  memo: string;
  status: RequestStatus;
  makerEmp: string;
  makerName: string;
  createdAt: string;
  checkerEmp?: string;
  checkerName?: string;
  decidedAt?: string;
  rejectReason?: string;
  instructionId?: string;
  /** CSI expiry (epoch seconds): after it, an unconfirmed instruction can no longer settle. */
  csiExpiry?: number;
  signer?: string;
  chainRef?: string;
  error?: string;
  checks: Check[];
  history: Array<{ ts: string; status: RequestStatus; note?: string }>;
}

export interface RequestInput {
  type: RequestType;
  chain: ChainKind;
  fromWallet?: string;
  toWallet?: string;
  amount: number;
  memo?: string;
}

export interface Limits {
  perRequest: Record<RequestType, number>;
  supplyCapPerChain: number;
}

export const DEFAULT_LIMITS: Limits = {
  perRequest: { MINT: 500_000_000, ALLOCATE: 300_000_000, TRANSFER: 300_000_000, REDEEM: 300_000_000 },
  supplyCapPerChain: 10_000_000_000,
};

interface Actor {
  empId: string;
  name: string;
  role?: string;
  entitlements?: Entitlement[];
  ip?: string;
}

const ANOMALY_LABEL: Record<string, string> = { velocity: "速率超限", duplicate: "重複參考", burst: "經辦連續申請" };

const TERMINAL: ReadonlySet<RequestStatus> = new Set(["SETTLED", "FAILED", "REJECTED", "CANCELLED"]);

const SYSTEM: Actor = { empId: "SYSTEM", name: "系統", role: "system" };

export interface Reconciliation {
  ok: boolean;
  supply: Record<ChainKind, number>;
  totalSupply: number;
  liability: number;
  diff: number;
  checkedAt: string;
}

/**
 * Maker/checker operations: requests, pre-checks, approval with step-up OTP,
 * CSI signing, Chain Router submission, watcher confirmation, core banking
 * earmark/credit, and the global invariant
 *     Besu supply + Canton supply = tokenized deposit liability.
 */
export class OperationsService {
  private readonly requests = new Map<string, OpsRequest>();
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  intakePaused = false;
  pauseReason?: string;
  /** Set when an operator pulled the kill switch (vs. an automatic invariant pause). */
  pause?: { manual: boolean; by: string; at: string };
  anomaly: AnomalyConfig = DEFAULT_ANOMALY;
  lastReconciliation?: Reconciliation;

  constructor(
    private readonly wallets: WalletRegistry,
    private readonly router: ChainRouter,
    private readonly signer: InstructionSigner,
    private readonly core: CoreBanking,
    private readonly audit: AuditLog,
    readonly limits: Limits = structuredClone(DEFAULT_LIMITS),
    private readonly clock: () => Date = () => new Date()
  ) {}

  /** Serializes state-changing operations so balance checks cannot race. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private nowIso() {
    return this.clock().toISOString();
  }

  private nextId(): string {
    this.seq += 1;
    const d = this.clock().toISOString().slice(0, 10).replace(/-/g, "");
    return `REQ-${d}-${String(this.seq).padStart(4, "0")}`;
  }

  // --- input & pre-checks ---------------------------------------------------

  normalize(body: any): RequestInput {
    const type = String(body?.type ?? "").toUpperCase() as RequestType;
    if (!(type in REQUEST_LABEL)) throw new HttpError(400, "BAD_TYPE", "不支援的作業類型");
    let chain: ChainKind;
    try {
      chain = parseChain(body?.chain);
    } catch {
      throw new HttpError(400, "BAD_CHAIN", "請選擇 BESU 或 CANTON");
    }
    const amount = Number(body?.amount);
    const memo = String(body?.memo ?? "").trim().slice(0, 200);
    const str = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v));
    return { type, chain, fromWallet: str(body?.fromWallet), toWallet: str(body?.toWallet), amount, memo };
  }

  /** Amount still committed by requests that have not settled yet. */
  private pendingOut(walletId: string, chain: ChainKind, excludeId?: string): number {
    let sum = 0;
    for (const r of this.requests.values()) {
      if (r.id === excludeId || r.chain !== chain || r.fromWallet !== walletId) continue;
      if (r.status === "PENDING_APPROVAL" || r.status === "FUNDED") sum += r.amount;
    }
    return sum;
  }

  private pendingMints(chain: ChainKind, excludeId?: string): number {
    let sum = 0;
    for (const r of this.requests.values()) {
      if (r.id !== excludeId && r.chain === chain && r.type === "MINT" && (r.status === "PENDING_APPROVAL" || r.status === "FUNDED")) sum += r.amount;
    }
    return sum;
  }

  async precheck(input: RequestInput, actor?: Actor, excludeId?: string): Promise<Check[]> {
    const checks: Check[] = [];
    const add = (id: string, label: string, ok: boolean, detail?: string) => checks.push({ id, label, ok, detail });
    const { type, chain } = input;
    const fmt = (n: number) => "NT$" + n.toLocaleString("en-US");

    if (actor) {
      const ent = TYPE_ENTITLEMENT[type];
      add("role", "PAM 角色具申請權限", !!actor.entitlements?.includes(ent), actor.entitlements?.includes(ent) ? actor.role : `缺少 ${ent}`);
    }
    add("intake", "系統未暫停受理", !this.intakePaused, this.intakePaused ? this.pauseReason : undefined);

    const limit = this.limits.perRequest[type];
    const amountOk = Number.isSafeInteger(input.amount) && input.amount > 0 && input.amount <= limit;
    add("amount", `金額為正整數且不超過單筆上限 ${fmt(limit)}`, amountOk, Number.isFinite(input.amount) ? fmt(input.amount) : "未填");

    const from = input.fromWallet ? this.wallets.get(input.fromWallet) : undefined;
    const to = input.toWallet ? this.wallets.get(input.toWallet) : undefined;
    let routeOk = false;
    let routeDetail = "";
    switch (type) {
      case "MINT":
        routeOk = !!to && to.kind === "HQ" && !input.fromWallet;
        routeDetail = "鑄造僅能入總行託管錢包";
        break;
      case "ALLOCATE":
        routeOk = !!from && !!to && from.kind === "HQ" && to.kind === "BRANCH";
        routeDetail = "調撥須由總行託管錢包至分行錢包";
        break;
      case "TRANSFER":
        routeOk = !!from && !!to && from.kind === "BRANCH" && from.id !== to.id;
        routeDetail = "轉帳須由分行錢包轉出，且收付方不同";
        break;
      case "REDEEM":
        routeOk = !!from && !input.toWallet;
        routeDetail = "贖回須指定轉出錢包";
        break;
    }
    add("route", "收付錢包符合作業規則", routeOk, routeDetail);

    if (to) add("whitelist", "收款錢包在白名單內", to.whitelisted, to.whitelisted ? to.name : `${to.name}：${to.note ?? "未列白名單"}`);

    const route = this.router.route(chain);
    if (from && type !== "MINT") {
      const bal = rawToTwd(await route.adapter.balanceOf(nativeId(from, chain)));
      const avail = bal - this.pendingOut(from.id, chain, excludeId);
      add("balance", `${from.name}（${chain}）可用餘額足夠`, avail >= input.amount, `可用 ${fmt(avail)}`);
    }
    if (type === "MINT") {
      const supply = rawToTwd(await route.adapter.totalSupply());
      const after = supply + this.pendingMints(chain, excludeId) + (amountOk ? input.amount : 0);
      add("supplyCap", `${chain} 流通量不超過上限 ${fmt(this.limits.supplyCapPerChain)}`, after <= this.limits.supplyCapPerChain, `鑄造後 ${fmt(after)}`);
      const reserve = this.core.snapshot().reserve;
      add("core", "核心系統準備帳戶足額可圈存", reserve >= input.amount, `可圈存 ${fmt(reserve)}`);
    }
    checks.push(...anomalyChecks(input, actor?.empId, [...this.requests.values()], Date.parse(this.nowIso()), this.anomaly, excludeId));
    return checks;
  }

  // --- maker ------------------------------------------------------------------

  private requireEnt(s: Actor, e: Entitlement) {
    if (!s.entitlements?.includes(e)) {
      this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "ACCESS_DENIED", result: "REFUSED", detail: `缺少權限 ${e}`, ip: s.ip });
      throw new HttpError(403, "FORBIDDEN", "您的 PAM 角色無此權限");
    }
  }

  async create(s: Actor, body: any): Promise<OpsRequest> {
    return this.exclusive(async () => {
      const input = this.normalize(body);
      this.requireEnt(s, TYPE_ENTITLEMENT[input.type]);
      const checks = await this.precheck(input, s);
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) {
        this.audit.append({
          actor: s.empId, actorName: s.name, role: s.role, action: `REQUEST_${input.type}`, result: "REFUSED",
          amount: Number.isFinite(input.amount) ? input.amount : undefined, chain: input.chain,
          target: [input.fromWallet, input.toWallet].filter(Boolean).join("→"),
          detail: "預檢未通過：" + failed.map((c) => c.label + (c.detail ? `（${c.detail}）` : "")).join("；"), ip: s.ip,
        });
        this.alertAnomaly(failed, s, input);
        throw new HttpError(422, "PRECHECK_FAILED", "預檢未通過，申請未送出", { checks });
      }
      const now = this.nowIso();
      const r: OpsRequest = {
        id: this.nextId(), ...input, memo: input.memo ?? "", status: "PENDING_APPROVAL",
        makerEmp: s.empId, makerName: s.name, createdAt: now, checks,
        history: [{ ts: now, status: "PENDING_APPROVAL", note: `${s.name} 提出申請` }],
      };
      this.requests.set(r.id, r);
      this.audit.append({
        actor: s.empId, actorName: s.name, role: s.role, action: `REQUEST_${r.type}`, result: "SUCCESS", target: r.id,
        amount: r.amount, chain: r.chain, detail: `${REQUEST_LABEL[r.type]} ${this.routeText(r)}${r.memo ? "；" + r.memo : ""}`, ip: s.ip,
        before: null,
        after: { status: r.status, type: r.type, chain: r.chain, fromWallet: r.fromWallet ?? null, toWallet: r.toWallet ?? null, amount: r.amount, memo: r.memo, makerEmp: r.makerEmp },
      });
      return r;
    });
  }

  cancel(s: Actor, id: string): Promise<OpsRequest> {
    return this.exclusive(async () => this.cancelNow(s, id));
  }

  private cancelNow(s: Actor, id: string): OpsRequest {
    const r = this.mustGet(id);
    if (r.makerEmp !== s.empId || r.status !== "PENDING_APPROVAL") throw new HttpError(409, "CANNOT_CANCEL", "僅能撤回本人待覆核的申請");
    const chg = this.setStatus(r, "CANCELLED", `${s.name} 撤回`);
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "REQUEST_CANCEL", result: "INFO", target: r.id, amount: r.amount, chain: r.chain, ip: s.ip, ...chg });
    return r;
  }

  // --- checker ----------------------------------------------------------------

  async approve(s: Actor, id: string, stepUpOk: boolean): Promise<OpsRequest> {
    return this.exclusive(async () => {
      this.requireEnt(s, "APPROVE");
      const r = this.mustGet(id);
      const base = { actor: s.empId, actorName: s.name, role: s.role, target: r.id, amount: r.amount, chain: r.chain, ip: s.ip };
      if (r.status !== "PENDING_APPROVAL") throw new HttpError(409, "NOT_PENDING", "此申請已非待覆核狀態");
      if (r.makerEmp === s.empId) {
        this.audit.append({ ...base, action: "APPROVE", result: "REFUSED", detail: "職能分離：不可核准本人申請" });
        throw new HttpError(403, "SOD_SELF_APPROVAL", "職能分離：不可核准本人申請");
      }
      if (!stepUpOk) {
        this.audit.append({ ...base, action: "APPROVE", result: "REFUSED", detail: "第二因子驗證失敗" });
        throw new HttpError(401, "STEP_UP_FAILED", "OTP 錯誤，未核准");
      }
      const checks = await this.precheck(r, undefined, r.id);
      if (r.status !== "PENDING_APPROVAL") throw new HttpError(409, "NOT_PENDING", "此申請已非待覆核狀態");
      r.checks = checks;
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) {
        this.audit.append({ ...base, action: "APPROVE", result: "REFUSED", detail: "覆核時預檢未通過：" + failed.map((c) => c.label).join("；") });
        this.alertAnomaly(failed, s, r);
        throw new HttpError(422, "PRECHECK_FAILED", "覆核時預檢未通過，請退回此申請", { checks });
      }
      r.checkerEmp = s.empId;
      r.checkerName = s.name;
      r.decidedAt = this.nowIso();
      this.audit.append({
        ...base, action: "APPROVE", result: "SUCCESS", detail: `核准 ${REQUEST_LABEL[r.type]}（OTP 已驗證）`,
        before: { status: r.status, checkerEmp: null, decidedAt: null },
        after: { status: r.status, checkerEmp: r.checkerEmp, decidedAt: r.decidedAt },
      });
      await this.settle(r, s);
      return r;
    });
  }

  reject(s: Actor, id: string, reason: string): Promise<OpsRequest> {
    return this.exclusive(async () => this.rejectNow(s, id, reason));
  }

  private rejectNow(s: Actor, id: string, reason: string): OpsRequest {
    this.requireEnt(s, "APPROVE");
    const r = this.mustGet(id);
    if (r.status !== "PENDING_APPROVAL") throw new HttpError(409, "NOT_PENDING", "此申請已非待覆核狀態");
    if (r.makerEmp === s.empId) throw new HttpError(403, "SOD_SELF_APPROVAL", "職能分離：不可處理本人申請");
    const why = String(reason ?? "").trim().slice(0, 200);
    if (why.length < 2) throw new HttpError(400, "REASON_REQUIRED", "請填寫退回原因");
    const chg = this.setStatus(r, "REJECTED", `${s.name} 退回：${why}`, { checkerEmp: s.empId, checkerName: s.name, decidedAt: this.nowIso(), rejectReason: why });
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "REJECT", result: "REJECTED", target: r.id, amount: r.amount, chain: r.chain, detail: why, ip: s.ip, ...chg });
    return r;
  }

  // --- settlement -------------------------------------------------------------

  private async settle(r: OpsRequest, approver: Actor): Promise<void> {
    const route = this.router.route(r.chain);
    const from = r.fromWallet ? this.wallets.get(r.fromWallet) : undefined;
    const to = r.toWallet ? this.wallets.get(r.toWallet) : undefined;
    try {
      if (r.type === "MINT") this.core.earmark(r.id, r.amount);
      const signed = await buildSignedInstruction(
        {
          profile: route.profile,
          intent: TYPE_INTENT[r.type],
          from: from ? nativeId(from, r.chain) : undefined,
          to: to ? nativeId(to, r.chain) : undefined,
          amountRaw: twdToRaw(r.amount),
          reference: { requestId: r.id, type: r.type, maker: r.makerEmp, checker: approver.empId },
        },
        this.signer
      );
      const funded = this.setStatus(r, "FUNDED", r.type === "MINT" ? "核心系統已圈存；CSI 已簽章" : "CSI 已簽章", {
        instructionId: signed.csi.instructionId, csiExpiry: signed.csi.expiry, signer: signed.signer,
      });
      this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "CSI_SIGNED", result: "SUCCESS", target: r.id, chain: r.chain, amount: r.amount, detail: `instructionId ${signed.csi.instructionId}；signer ${signed.signer}`, ...funded });

      const res = await this.router.submit(signed);
      const submitted = this.setStatus(r, "SUBMITTED", `已送 ${r.chain}${res.alreadyExecuted ? "（重送，帳本已執行）" : ""}`, { chainRef: res.chainRef });
      this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "CHAIN_SUBMIT", result: "SUCCESS", target: r.id, chain: r.chain, amount: r.amount, chainRef: res.chainRef, ...submitted });
      await this.confirm(r);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      r.error = message.slice(0, 300);
      // A timeout or dropped connection does not mean the ledger refused: the
      // transaction may still land. Releasing the earmark then would leave
      // tokens on-chain with no deposit behind them. So unless the ledger gave
      // a definite refusal, keep the earmark and let the watcher decide.
      if (r.instructionId && !isDefiniteRefusal(err)) {
        let executed: boolean | undefined;
        try {
          executed = await route.adapter.isExecuted(r.instructionId);
        } catch {
          executed = undefined;
        }
        if (executed !== false || (r.csiExpiry !== undefined && this.nowSeconds() <= r.csiExpiry)) {
          const chg = this.setStatus(r, "SUBMITTED", "送出結果未確認，保留圈存，待帳本確認：" + r.error);
          this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "SETTLEMENT", result: "INFO", target: r.id, chain: r.chain, amount: r.amount, detail: "送出結果未確認，保留圈存待確認：" + r.error, ...chg });
          if (executed) await this.confirm(r);
          return;
        }
      }
      if (r.type === "MINT") this.core.releaseEarmark(r.id);
      const chg = this.setStatus(r, "FAILED", "結算失敗：" + r.error);
      this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "SETTLEMENT", result: "FAILED", target: r.id, chain: r.chain, amount: r.amount, detail: r.error + (r.type === "MINT" ? "；已解除圈存" : ""), ...chg });
    }
  }

  /** Watcher step: marks SUBMITTED instructions final once the ledger shows them. */
  private async confirm(r: OpsRequest): Promise<boolean> {
    const route = this.router.route(r.chain);
    if (!r.instructionId || !(await route.adapter.isExecuted(r.instructionId))) return false;
    if (r.type === "MINT") this.core.confirmEarmark(r.id);
    if (r.type === "REDEEM") this.core.creditRedemption(r.id, r.amount);
    const label = { MINT: "已鑄造", ALLOCATE: "已調撥", TRANSFER: "已轉帳", REDEEM: "已贖回並入帳" }[r.type];
    const chg = this.setStatus(r, "SETTLED", label);
    this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "SETTLED", result: "SUCCESS", target: r.id, chain: r.chain, amount: r.amount, chainRef: r.chainRef, detail: `${REQUEST_LABEL[r.type]} ${this.routeText(r)} ${label}`, ...chg });
    await this.reconcile();
    return true;
  }

  /** Polls SUBMITTED requests (live ledgers can confirm after submit returns). */
  async watch(): Promise<number> {
    let n = 0;
    for (const r of this.requests.values()) {
      if (r.status !== "SUBMITTED") continue;
      if (await this.exclusive(() => this.confirm(r))) {
        n++;
      } else if (r.csiExpiry !== undefined && this.nowSeconds() > r.csiExpiry + EXPIRY_GRACE_SECONDS) {
        // The signed CSI has expired unexecuted, so it can never settle: only now release.
        await this.exclusive(async () => {
          if (r.status !== "SUBMITTED" || (r.instructionId && (await this.router.route(r.chain).adapter.isExecuted(r.instructionId)))) return;
          if (r.type === "MINT") this.core.releaseEarmark(r.id);
          const chg = this.setStatus(r, "FAILED", "CSI 已逾期且帳本未執行" + (r.type === "MINT" ? "；已解除圈存" : ""));
          this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "SETTLEMENT", result: "FAILED", target: r.id, chain: r.chain, amount: r.amount, detail: "CSI 已逾期且帳本未執行", ...chg });
        });
      }
    }
    return n;
  }

  private nowSeconds(): number {
    return Math.floor(Date.parse(this.nowIso()) / 1000);
  }

  async reconcile(): Promise<Reconciliation> {
    const supply = {} as Record<ChainKind, number>;
    for (const c of this.router.chains()) supply[c] = rawToTwd(await this.router.route(c).adapter.totalSupply());
    const totalSupply = Object.values(supply).reduce((a, b) => a + b, 0);
    const liability = this.core.snapshot().tokenizedLiability;
    const rec: Reconciliation = { ok: totalSupply === liability, supply, totalSupply, liability, diff: totalSupply - liability, checkedAt: this.nowIso() };
    const wasOk = this.lastReconciliation?.ok ?? true;
    this.lastReconciliation = rec;
    if (!rec.ok) {
      const pausedBefore = { intakePaused: this.intakePaused, pauseReason: this.pauseReason ?? null };
      if (!this.intakePaused || this.pause?.manual) this.pause = { manual: false, by: "系統（全域不變量）", at: rec.checkedAt };
      this.intakePaused = true;
      this.pauseReason = `全域不變量不符：流通量 ${totalSupply.toLocaleString()} ≠ 存款負債 ${liability.toLocaleString()}`;
      if (wasOk) this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "INVARIANT_CHECK", result: "ALERT", detail: this.pauseReason + "；已暫停受理", before: pausedBefore, after: { intakePaused: true, pauseReason: this.pauseReason } });
    }
    return rec;
  }

  // --- security: anomaly alerts and kill switch -------------------------------

  private alertAnomaly(failed: Check[], s: Actor, input: RequestInput) {
    const hits = failed.filter((c) => (ANOMALY_CHECK_IDS as readonly string[]).includes(c.id));
    if (!hits.length) return;
    this.audit.append({
      actor: s.empId, actorName: s.name, role: s.role, action: "ANOMALY_DETECTED", result: "ALERT", chain: input.chain,
      amount: Number.isFinite(input.amount) ? input.amount : undefined,
      target: [input.fromWallet, input.toWallet].filter(Boolean).join("→") || undefined,
      detail: `${input.type} 觸發異常規則：` + hits.map((c) => `${ANOMALY_LABEL[c.id] ?? c.id}（${c.detail ?? c.label}）`).join("；"), ip: s.ip,
    });
  }

  /** Rolling mint and burn value (all chains) against the velocity limit. */
  velocityNow(): { mint: number; burn: number; max: number; windowMinutes: number } {
    const now = Date.parse(this.nowIso());
    const all = [...this.requests.values()];
    return { mint: velocity(all, "MINT", now, this.anomaly), burn: velocity(all, "REDEEM", now, this.anomaly), max: this.anomaly.velocityMax, windowMinutes: this.anomaly.windowMinutes };
  }

  /**
   * Kill switch: stops intake AND approvals (every approval re-runs the
   * "intake" pre-check), so nothing new is signed or sent to a ledger.
   * Pausing is always allowed (fail closed).
   */
  killSwitch(s: Actor, reason: string): void {
    this.requireEnt(s, "KILL_SWITCH");
    const why = String(reason ?? "").trim().slice(0, 200);
    if (why.length < 4) throw new HttpError(400, "REASON_REQUIRED", "請填寫暫停原因（至少 4 字）");
    if (this.intakePaused) throw new HttpError(409, "ALREADY_PAUSED", "系統已在暫停狀態");
    this.intakePaused = true;
    this.pauseReason = `緊急暫停（${s.name}）：${why}`;
    this.pause = { manual: true, by: `${s.name}（${s.empId}）`, at: this.nowIso() };
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "KILL_SWITCH_ON", result: "ALERT", detail: why, ip: s.ip, before: { intakePaused: false }, after: { intakePaused: true, pauseReason: this.pauseReason } });
  }

  /** Resume only after a fresh reconciliation shows the invariant holds. */
  async resume(s: Actor, reason: string): Promise<void> {
    this.requireEnt(s, "KILL_SWITCH");
    const why = String(reason ?? "").trim().slice(0, 200);
    if (why.length < 4) throw new HttpError(400, "REASON_REQUIRED", "請填寫恢復原因（至少 4 字）");
    if (!this.intakePaused) throw new HttpError(409, "NOT_PAUSED", "系統未暫停");
    const rec = await this.reconcile();
    if (!rec.ok) {
      this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "KILL_SWITCH_OFF", result: "REFUSED", detail: "全域不變量仍不符，不得恢復", ip: s.ip });
      throw new HttpError(409, "INVARIANT_BROKEN", "全域不變量仍不符，不得恢復受理");
    }
    const before = { intakePaused: true, pauseReason: this.pauseReason ?? null };
    this.intakePaused = false;
    this.pauseReason = undefined;
    this.pause = undefined;
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "KILL_SWITCH_OFF", result: "SUCCESS", detail: why, ip: s.ip, before, after: { intakePaused: false, pauseReason: null } });
  }

  // --- parameter maintenance (R-19: master data change with before/after) ------

  /**
   * Changes the per-request limits and/or the per-chain supply cap. Admin (JIT)
   * only; every change is written to the audit trail with old and new values.
   */
  updateLimits(s: Actor, patch: any, reason: string): Limits {
    this.requireEnt(s, "SYSTEM_CONFIG");
    const why = String(reason ?? "").trim().slice(0, 200);
    if (why.length < 4) throw new HttpError(400, "REASON_REQUIRED", "請填寫變更原因（至少 4 字）");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new HttpError(400, "BAD_LIMITS", "limits 須為物件");
    const next: Limits = { perRequest: { ...this.limits.perRequest }, supplyCapPerChain: this.limits.supplyCapPerChain };
    const amount = (v: unknown, name: string) => {
      if (!Number.isSafeInteger(v) || (v as number) <= 0) throw new HttpError(400, "BAD_LIMITS", `${name} 須為正整數`);
      return v as number;
    };
    if (patch.supplyCapPerChain !== undefined) next.supplyCapPerChain = amount(patch.supplyCapPerChain, "supplyCapPerChain");
    if (patch.perRequest !== undefined) {
      if (!patch.perRequest || typeof patch.perRequest !== "object") throw new HttpError(400, "BAD_LIMITS", "perRequest 須為物件");
      for (const [k, v] of Object.entries(patch.perRequest)) {
        if (!Object.prototype.hasOwnProperty.call(next.perRequest, k)) throw new HttpError(400, "BAD_LIMITS", `未知的作業類型 ${k}`);
        next.perRequest[k as RequestType] = amount(v, `perRequest.${k}`);
      }
    }
    for (const [k, v] of Object.entries(next.perRequest)) {
      if (v > next.supplyCapPerChain) throw new HttpError(400, "BAD_LIMITS", `${k} 單筆上限不得高於單鏈發行上限`);
    }
    const before = JSON.parse(JSON.stringify(this.limits));
    if (JSON.stringify(before) === JSON.stringify(next)) throw new HttpError(409, "NO_CHANGE", "內容未變更");
    this.limits.perRequest = next.perRequest;
    this.limits.supplyCapPerChain = next.supplyCapPerChain;
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "CONFIG_LIMITS", result: "SUCCESS", target: "limits", detail: why, ip: s.ip, before, after: JSON.parse(JSON.stringify(this.limits)) });
    return this.limits;
  }

  // --- house keeping (R-27) -----------------------------------------------------

  /** Terminal requests whose last status change is older than the cutoff. */
  terminalBefore(cutoffIso: string): OpsRequest[] {
    return [...this.requests.values()].filter((r) => TERMINAL.has(r.status) && (r.history.at(-1)?.ts ?? r.createdAt) < cutoffIso);
  }

  /** Drops archived requests from the online store (only if still terminal). */
  forgetArchived(ids: string[], file: string): Promise<number> {
    return this.exclusive(async () => {
      let n = 0;
      for (const id of ids) {
        const r = this.requests.get(id);
        if (r && TERMINAL.has(r.status)) {
          this.requests.delete(id);
          n++;
        }
      }
      this.audit.append({ actor: SYSTEM.empId, actorName: SYSTEM.name, role: SYSTEM.role, action: "HOUSEKEEPING", result: "SUCCESS", target: file, detail: `線上資料移轉至封存 ${n} 筆`, before: { onlineRequests: this.requests.size + n }, after: { onlineRequests: this.requests.size, archivedTo: file } });
      return n;
    });
  }

  // --- reads ------------------------------------------------------------------

  private mustGet(id: string): OpsRequest {
    const r = this.requests.get(id);
    if (!r) throw new HttpError(404, "NOT_FOUND", "查無此申請");
    return r;
  }

  get(id: string): OpsRequest {
    return this.mustGet(id);
  }

  list(filter: { status?: RequestStatus; makerEmp?: string } = {}): OpsRequest[] {
    return [...this.requests.values()]
      .filter((r) => (!filter.status || r.status === filter.status) && (!filter.makerEmp || r.makerEmp === filter.makerEmp))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id.localeCompare(a.id)));
  }

  async walletBalances(): Promise<Array<Wallet & { balances: Record<ChainKind, number>; pendingOut: number }>> {
    const out = [];
    for (const w of this.wallets.all()) {
      const balances = {} as Record<ChainKind, number>;
      for (const c of this.router.chains()) balances[c] = rawToTwd(await this.router.route(c).adapter.balanceOf(nativeId(w, c)));
      const pendingOut = CHAINS.reduce((a, c) => a + this.pendingOut(w.id, c), 0);
      out.push({ ...w, balances, pendingOut });
    }
    return out;
  }

  private routeText(r: Pick<OpsRequest, "fromWallet" | "toWallet">): string {
    const n = (id?: string) => (id ? this.wallets.get(id)?.name ?? id : "");
    if (r.fromWallet && r.toWallet) return `${n(r.fromWallet)} → ${n(r.toWallet)}`;
    return n(r.toWallet ?? r.fromWallet);
  }

  /** Changes status and returns the before/after pair for the audit entry (R-19). */
  private setStatus(r: OpsRequest, status: RequestStatus, note?: string, extra: Partial<OpsRequest> = {}): { before: object; after: object } {
    const keys = Object.keys(extra) as Array<keyof OpsRequest>;
    const before: Record<string, unknown> = { status: r.status };
    for (const k of keys) before[k] = r[k] ?? null;
    Object.assign(r, extra);
    r.status = status;
    r.history.push({ ts: this.nowIso(), status, note });
    const after: Record<string, unknown> = { status };
    for (const k of keys) after[k] = r[k] ?? null;
    return { before, after };
  }

  /** Demo seeding runs the real path with a system maker/checker pair. */
  async seed(steps: RequestInput[], maker: Actor, checker: Actor): Promise<void> {
    for (const s of steps) {
      const r = await this.create(maker, s);
      await this.approve(checker, r.id, true);
    }
  }
}
