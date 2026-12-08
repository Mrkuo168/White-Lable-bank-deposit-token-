import { HttpError } from "../util.js";
import { assertAmount, LedgerTx, ProgrammableLedger } from "./ledger.js";

/**
 * Programmable contracts used by the scenarios. Each holds tokens in its own
 * CONTRACT wallet, so balances are visible on the ledger and the global
 * invariant still counts them. Semantics mirror the PoC contract set
 * (Escrow / AtomicSwap / BatchSettlement / mandate / loan / collateral /
 * issuance / receivable); a live adapter implements the same calls on-chain.
 */

export type ContractKind = "ESCROW" | "SWAP" | "MANDATE" | "LOAN" | "COLLATERAL" | "INVEST_RULE" | "CASH_POOL" | "BOND" | "RECEIVABLE";

export interface ContractBase {
  id: string;
  kind: ContractKind;
  scenario?: string;
  status: string;
  createdAt: string;
  wallet: string;
  events: Array<{ ts: string; event: string; detail?: string; tx?: string }>;
}

export class ContractRegistry {
  private readonly items = new Map<string, ContractBase>();
  private seq = 0;

  constructor(readonly ledger: ProgrammableLedger, readonly clock: () => Date = () => new Date()) {}

  now(): Date {
    return this.clock();
  }

  create<T extends ContractBase>(kind: ContractKind, scenario: string | undefined, init: Omit<T, keyof ContractBase>, status = "OPEN"): T {
    const id = `${kind.slice(0, 3)}-${String(++this.seq).padStart(4, "0")}`;
    const wallet = `contract:${id}`;
    this.ledger.openWallet({ id: wallet, owner: id, kind: "CONTRACT", bank: "-" });
    const c = { id, kind, scenario, status, createdAt: this.now().toISOString(), wallet, events: [], ...init } as unknown as T;
    this.items.set(id, c);
    this.event(c, "CREATED");
    return c;
  }

  get<T extends ContractBase>(id: string, kind?: ContractKind): T {
    const c = this.items.get(id);
    if (!c || (kind && c.kind !== kind)) throw new HttpError(404, "UNKNOWN_CONTRACT", `合約不存在 ${id}`);
    return c as T;
  }

  event(c: ContractBase, event: string, detail?: string, tx?: LedgerTx) {
    c.events.push({ ts: this.now().toISOString(), event, detail, tx: tx?.txId });
  }

  list(filter: { scenario?: string; kind?: ContractKind } = {}): ContractBase[] {
    return [...this.items.values()].filter((c) => (!filter.scenario || c.scenario === filter.scenario) && (!filter.kind || c.kind === filter.kind));
  }
}

// --- Escrow / conditional payment (02, 04, 16) --------------------------------

export interface Escrow extends ContractBase {
  asset: string;
  amount: number;
  payer: string;
  payee: string;
  conditions: Record<string, { by: string; met: boolean; at?: string; detail?: string }>;
  deadline: string;
}

export class EscrowService {
  constructor(private readonly reg: ContractRegistry) {}

  open(p: { scenario?: string; asset: string; amount: number; payer: string; payee: string; conditions: Array<{ name: string; by: string }>; deadline: Date }): Escrow {
    assertAmount(p.amount);
    if (!p.conditions.length) throw new HttpError(422, "NO_CONDITIONS", "條件式付款至少需一個條件");
    const e = this.reg.create<Escrow>("ESCROW", p.scenario, {
      asset: p.asset, amount: p.amount, payer: p.payer, payee: p.payee, deadline: p.deadline.toISOString(),
      conditions: Object.fromEntries(p.conditions.map((c) => [c.name, { by: c.by, met: false }])),
    });
    const tx = this.reg.ledger.transfer(p.asset, p.payer, e.wallet, p.amount, `圈存於條件支付合約 ${e.id}`, p.scenario);
    e.status = "FUNDED";
    this.reg.event(e, "FUNDED", undefined, tx);
    return e;
  }

  /** An authorised attester (land office, carrier, customs, document checker) confirms a condition. */
  attest(id: string, condition: string, by: string, detail?: string): Escrow {
    const e = this.reg.get<Escrow>(id, "ESCROW");
    if (e.status !== "FUNDED") throw new HttpError(409, "ESCROW_CLOSED", `合約狀態為 ${e.status}`);
    const c = e.conditions[condition];
    if (!c) throw new HttpError(422, "UNKNOWN_CONDITION", `沒有條件 ${condition}`);
    if (c.by !== by) throw new HttpError(403, "NOT_ATTESTER", `${by} 不是條件 ${condition} 的指定確認方`);
    if (Date.parse(e.deadline) < this.reg.now().getTime()) throw new HttpError(409, "ESCROW_EXPIRED", "已逾期，僅能退款");
    Object.assign(c, { met: true, at: this.reg.now().toISOString(), detail });
    this.reg.event(e, "CONDITION_MET", `${condition}（${by}）`);
    return e;
  }

  /** Releases to the payee once every condition is met. Anyone may call it. */
  release(id: string): LedgerTx {
    const e = this.reg.get<Escrow>(id, "ESCROW");
    if (e.status !== "FUNDED") throw new HttpError(409, "ESCROW_CLOSED", `合約狀態為 ${e.status}`);
    const open = Object.entries(e.conditions).filter(([, c]) => !c.met).map(([n]) => n);
    if (open.length) throw new HttpError(409, "CONDITIONS_PENDING", `條件未齊備：${open.join("、")}`);
    const tx = this.reg.ledger.transfer(e.asset, e.wallet, e.payee, e.amount, `條件齊備，自動撥付 ${e.id}`, e.scenario);
    e.status = "RELEASED";
    this.reg.event(e, "RELEASED", undefined, tx);
    return tx;
  }

  /** After the deadline, unreleased funds go back to the payer. */
  refund(id: string): LedgerTx {
    const e = this.reg.get<Escrow>(id, "ESCROW");
    if (e.status !== "FUNDED") throw new HttpError(409, "ESCROW_CLOSED", `合約狀態為 ${e.status}`);
    if (Date.parse(e.deadline) >= this.reg.now().getTime()) throw new HttpError(409, "NOT_EXPIRED", "尚未逾期，不得退款");
    const tx = this.reg.ledger.transfer(e.asset, e.wallet, e.payer, e.amount, `逾期退還付款方 ${e.id}`, e.scenario);
    e.status = "REFUNDED";
    this.reg.event(e, "REFUNDED", undefined, tx);
    return tx;
  }
}

// --- Atomic swap: DvP / PvP (03, 07, 09, 11, 12, 14) ---------------------------

export interface SwapLeg {
  party: string;
  asset: string;
  amount: number;
  /** Who receives this leg at settlement. */
  to: string;
  deposited: boolean;
}

export interface Swap extends ContractBase {
  legs: SwapLeg[];
  deadline: string;
}

export class SwapService {
  constructor(private readonly reg: ContractRegistry) {}

  open(p: { scenario?: string; legs: Array<Omit<SwapLeg, "deposited">>; deadline: Date }): Swap {
    if (p.legs.length < 2) throw new HttpError(422, "SWAP_LEGS", "同步交割至少需兩腳");
    p.legs.forEach((l) => assertAmount(l.amount));
    return this.reg.create<Swap>("SWAP", p.scenario, { legs: p.legs.map((l) => ({ ...l, deposited: false })), deadline: p.deadline.toISOString() });
  }

  deposit(id: string, party: string): LedgerTx {
    const s = this.reg.get<Swap>(id, "SWAP");
    if (s.status !== "OPEN") throw new HttpError(409, "SWAP_CLOSED", `合約狀態為 ${s.status}`);
    const leg = s.legs.find((l) => l.party === party && !l.deposited);
    if (!leg) throw new HttpError(422, "NO_LEG", `${party} 沒有待存入的交割腳`);
    const tx = this.reg.ledger.transfer(leg.asset, party, s.wallet, leg.amount, `存入同步交割合約 ${s.id}`, s.scenario);
    leg.deposited = true;
    this.reg.event(s, "DEPOSITED", `${party} ${leg.amount} ${leg.asset}`, tx);
    return tx;
  }

  /** All legs in → one atomic exchange. Otherwise nothing moves. */
  settle(id: string): LedgerTx[] {
    const s = this.reg.get<Swap>(id, "SWAP");
    if (s.status !== "OPEN") throw new HttpError(409, "SWAP_CLOSED", `合約狀態為 ${s.status}`);
    const missing = s.legs.filter((l) => !l.deposited).map((l) => l.party);
    if (missing.length) throw new HttpError(409, "LEGS_PENDING", `尚未存入：${missing.join("、")}`);
    const txs = this.reg.ledger.atomic(s.legs.map((l) => ({ asset: l.asset, from: s.wallet, to: l.to, amount: l.amount })), `同筆交換 ${s.id}`, s.scenario);
    s.status = "SETTLED";
    this.reg.event(s, "SETTLED", `${txs.length} 腳原子交割`);
    return txs;
  }

  /** Past the deadline: every deposited leg goes back to its owner. */
  unwind(id: string): LedgerTx[] {
    const s = this.reg.get<Swap>(id, "SWAP");
    if (s.status !== "OPEN") throw new HttpError(409, "SWAP_CLOSED", `合約狀態為 ${s.status}`);
    if (Date.parse(s.deadline) >= this.reg.now().getTime()) throw new HttpError(409, "NOT_EXPIRED", "尚未逾期");
    const back = s.legs.filter((l) => l.deposited);
    const txs = back.length ? this.reg.ledger.atomic(back.map((l) => ({ asset: l.asset, from: s.wallet, to: l.party, amount: l.amount })), `逾期退回 ${s.id}`, s.scenario) : [];
    s.status = "UNWOUND";
    this.reg.event(s, "UNWOUND");
    return txs;
  }
}

// --- Spending mandate for AI agents (06, 09, 13, 14) ----------------------------

export interface Mandate extends ContractBase {
  principal: string;
  agent: string;
  asset: string;
  perTxCap: number;
  totalCap: number;
  spent: number;
  purposes: string[];
  payees?: string[];
  expiresAt: string;
}

export class MandateService {
  constructor(private readonly reg: ContractRegistry) {}

  grant(p: { scenario?: string; principal: string; agent: string; asset: string; perTxCap: number; totalCap: number; purposes: string[]; payees?: string[]; validHours: number }): Mandate {
    assertAmount(p.perTxCap, "單筆上限");
    assertAmount(p.totalCap, "總額度");
    return this.reg.create<Mandate>("MANDATE", p.scenario, {
      principal: p.principal, agent: p.agent, asset: p.asset, perTxCap: p.perTxCap, totalCap: p.totalCap, spent: 0, purposes: p.purposes, payees: p.payees,
      expiresAt: new Date(this.reg.now().getTime() + p.validHours * 3_600_000).toISOString(),
    }, "ACTIVE");
  }

  /** Checks the request against the mandate and pays from the principal's wallet. */
  pay(id: string, req: { agent: string; payee: string; amount: number; purpose: string; memo: string }): LedgerTx {
    const m = this.authorize(id, req);
    let tx: LedgerTx;
    try {
      tx = this.reg.ledger.transfer(m.asset, m.principal, req.payee, req.amount, req.memo, m.scenario);
    } catch (err) {
      m.spent -= req.amount; // nothing moved: give the limit back
      throw err;
    }
    this.reg.event(m, "PAID", `${req.payee} ${req.amount}`, tx);
    return tx;
  }

  /**
   * Checks the request against the mandate and books it against the limits,
   * without moving tokens (the caller then moves them, e.g. into a swap).
   */
  authorize(id: string, req: { agent: string; payee: string; amount: number; purpose: string }): Mandate {
    const m = this.reg.get<Mandate>(id, "MANDATE");
    const why: string[] = [];
    if (m.status !== "ACTIVE") why.push(`授權狀態為 ${m.status}`);
    if (req.agent !== m.agent) why.push("非受託代理人");
    if (Date.parse(m.expiresAt) < this.reg.now().getTime()) why.push("授權已過期");
    if (!m.purposes.includes(req.purpose)) why.push(`用途 ${req.purpose} 不在授權範圍`);
    if (m.payees && !m.payees.includes(req.payee)) why.push("收款方不在授權名單");
    if (req.amount > m.perTxCap) why.push("超過單筆上限");
    if (m.spent + req.amount > m.totalCap) why.push("超過授權總額度");
    if (why.length) {
      this.reg.event(m, "REFUSED", why.join("；"));
      throw new HttpError(403, "MANDATE_REFUSED", why.join("；"));
    }
    m.spent += req.amount;
    this.reg.event(m, "AUTHORIZED", `${req.payee} ${req.amount}（${req.purpose}）`);
    return m;
  }

  revoke(id: string): void {
    const m = this.reg.get<Mandate>(id, "MANDATE");
    m.status = "REVOKED";
    this.reg.event(m, "REVOKED");
  }
}

// --- Loan (04, 17) -------------------------------------------------------------

export interface Loan extends ContractBase {
  borrower: string;
  asset: string;
  principal: number;
  rateBps: number;
  outstanding: number;
  disbursedTo?: string;
  repayments: Array<{ ts: string; amount: number }>;
}

// --- Collateral (15) -----------------------------------------------------------

export interface CollateralPosition extends ContractBase {
  provider: string;
  beneficiary: string;
  asset: string;
  units: number;
  haircutPct: number;
  requirement: number;
  lastPrice: number;
}

export class CollateralService {
  constructor(private readonly reg: ContractRegistry) {}

  post(p: { scenario?: string; provider: string; beneficiary: string; asset: string; units: number; price: number; haircutPct: number; requirement: number }): CollateralPosition {
    const c = this.reg.create<CollateralPosition>("COLLATERAL", p.scenario, {
      provider: p.provider, beneficiary: p.beneficiary, asset: p.asset, units: 0, haircutPct: p.haircutPct, requirement: p.requirement, lastPrice: p.price,
    }, "ACTIVE");
    this.topUp(c.id, p.units);
    return c;
  }

  value(c: CollateralPosition): number {
    return Math.floor((c.units * c.lastPrice * (100 - c.haircutPct)) / 100);
  }

  topUp(id: string, units: number): LedgerTx {
    const c = this.reg.get<CollateralPosition>(id, "COLLATERAL");
    const tx = this.reg.ledger.transfer(c.asset, c.provider, c.wallet, units, `擔保品移入 ${c.id}`, c.scenario);
    c.units += units;
    this.reg.event(c, "TOP_UP", `${units} ${c.asset}`, tx);
    return tx;
  }

  /**
   * Mark to market. Returns the action: CALL (provider must add `units`),
   * RETURN (excess `units` handed back) or OK.
   */
  revalue(id: string, price: number, requirement?: number): { action: "CALL" | "RETURN" | "OK"; units: number; value: number } {
    const c = this.reg.get<CollateralPosition>(id, "COLLATERAL");
    c.lastPrice = price;
    if (requirement !== undefined) c.requirement = requirement;
    const v = this.value(c);
    const perUnit = Math.max(1, Math.floor((price * (100 - c.haircutPct)) / 100));
    let res: { action: "CALL" | "RETURN" | "OK"; units: number; value: number };
    if (v < c.requirement) res = { action: "CALL", units: Math.ceil((c.requirement - v) / perUnit), value: v };
    else if (v - c.requirement >= perUnit) res = { action: "RETURN", units: Math.floor((v - c.requirement) / perUnit), value: v };
    else res = { action: "OK", units: 0, value: v };
    this.reg.event(c, "REVALUED", `價格 ${price}；擔保價值 ${v}；需求 ${c.requirement}；${res.action} ${res.units}`);
    return res;
  }

  returnExcess(id: string, units: number): LedgerTx {
    const c = this.reg.get<CollateralPosition>(id, "COLLATERAL");
    const tx = this.reg.ledger.transfer(c.asset, c.wallet, c.provider, units, `返還超額擔保 ${c.id}`, c.scenario);
    c.units -= units;
    this.reg.event(c, "RETURNED", `${units}`, tx);
    return tx;
  }

  /** Default: collateral goes to the beneficiary. */
  liquidate(id: string): LedgerTx {
    const c = this.reg.get<CollateralPosition>(id, "COLLATERAL");
    const tx = this.reg.ledger.transfer(c.asset, c.wallet, c.beneficiary, c.units, `違約處分撥付對手 ${c.id}`, c.scenario);
    c.units = 0;
    c.status = "LIQUIDATED";
    this.reg.event(c, "LIQUIDATED", undefined, tx);
    return tx;
  }
}

// --- Receivable certificates (17) ---------------------------------------------

export interface Receivable extends ContractBase {
  obligor: string;
  asset: string;
  face: number;
  maturity: string;
  /** Units pledged for financing, per holder. Pledged units cannot be financed twice. */
  pledged: Record<string, number>;
}
