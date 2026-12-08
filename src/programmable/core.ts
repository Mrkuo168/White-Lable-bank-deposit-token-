import { HttpError } from "../util.js";

/**
 * Client-side core banking (simulated) for the application scenarios.
 *
 * Each bank keeps customers' demand deposits and a "token reserve" account
 * (代幣專戶科目): converting deposits into deposit tokens moves money from the
 * customer's demand account into the reserve; redeeming moves it back. The
 * deposit stays the bank's liability to the customer the whole time, so
 *
 *     supply(deposit token of bank B, currency C) = tokenReserve(B, C)
 *
 * is the invariant checked after every scenario. Interbank settlement moves
 * central-bank reserve balances (wholesale settlement via the FISC platform).
 */
export interface CoreAccount {
  bank: string;
  id: string;
  owner: string;
  currency: string;
  balance: number;
  /** Amounts held for a pending purpose (earmark / 圈存), keyed by reference. */
  holds: Record<string, number>;
}

export class ClientCoreBanking {
  private readonly accounts = new Map<string, CoreAccount>();
  private readonly reserve = new Map<string, number>(); // bank|ccy -> tokenized liability
  private readonly cbReserve = new Map<string, number>(); // bank -> central bank reserve (TWD)
  private readonly journal: Array<{ ts: string; bank: string; entry: string; amount: number; currency: string; ref: string }> = [];

  constructor(private readonly clock: () => Date = () => new Date()) {}

  private k(bank: string, id: string) {
    return `${bank}|${id}`;
  }

  open(bank: string, id: string, owner: string, currency: string, balance = 0): CoreAccount {
    const key = this.k(bank, id);
    if (!this.accounts.has(key)) this.accounts.set(key, { bank, id, owner, currency, balance, holds: {} });
    return this.accounts.get(key)!;
  }

  account(bank: string, id: string): CoreAccount {
    const a = this.accounts.get(this.k(bank, id));
    if (!a) throw new HttpError(404, "UNKNOWN_ACCOUNT", `核心帳戶不存在 ${bank}/${id}`);
    return a;
  }

  available(a: CoreAccount): number {
    return a.balance - Object.values(a.holds).reduce((s, v) => s + v, 0);
  }

  private post(bank: string, entry: string, amount: number, currency: string, ref: string) {
    this.journal.push({ ts: this.clock().toISOString(), bank, entry, amount, currency, ref });
  }

  /** 活存 → 代幣專戶 (before minting deposit tokens). Idempotent per ref. */
  toTokenReserve(bank: string, accountId: string, amount: number, ref: string): void {
    if (this.journal.some((j) => j.ref === ref && j.entry === "TO_TOKEN_RESERVE")) return;
    const a = this.account(bank, accountId);
    if (this.available(a) < amount) throw new HttpError(422, "CORE_INSUFFICIENT", `${a.owner} 活存可用餘額不足`);
    a.balance -= amount;
    this.addReserve(bank, a.currency, amount);
    this.post(bank, "TO_TOKEN_RESERVE", amount, a.currency, ref);
  }

  /** 代幣專戶 → 活存 (after burning deposit tokens on redemption). Idempotent per ref. */
  fromTokenReserve(bank: string, accountId: string, amount: number, ref: string): void {
    if (this.journal.some((j) => j.ref === ref && j.entry === "FROM_TOKEN_RESERVE")) return;
    const a = this.account(bank, accountId);
    this.addReserve(bank, a.currency, -amount);
    a.balance += amount;
    this.post(bank, "FROM_TOKEN_RESERVE", amount, a.currency, ref);
  }

  /**
   * Bank-funded issuance (loan disbursement, financing): the bank books a loan
   * asset and the matching deposit liability straight into the token reserve.
   */
  lendToTokenReserve(bank: string, currency: string, amount: number, ref: string): void {
    this.addReserve(bank, currency, amount);
    this.post(bank, "LOAN_TO_TOKEN_RESERVE", amount, currency, ref);
  }

  /** Loan repayment out of tokens that were burned. */
  repayFromTokenReserve(bank: string, currency: string, amount: number, ref: string): void {
    this.addReserve(bank, currency, -amount);
    this.post(bank, "LOAN_REPAID_FROM_TOKEN_RESERVE", amount, currency, ref);
  }

  /** Interbank: payer bank's token reserve shrinks, payee bank's grows; CB reserves move. */
  interbankSettle(payerBank: string, payeeBank: string, amount: number, ref: string): void {
    if (this.journal.some((j) => j.ref === ref && j.entry === "INTERBANK_OUT")) return;
    const cb = this.cbReserve.get(payerBank) ?? 0;
    if (cb < amount) throw new HttpError(422, "CB_RESERVE_SHORT", `${payerBank} 央行準備金不足`);
    this.cbReserve.set(payerBank, cb - amount);
    this.cbReserve.set(payeeBank, (this.cbReserve.get(payeeBank) ?? 0) + amount);
    this.addReserve(payerBank, "TWD", -amount);
    this.addReserve(payeeBank, "TWD", amount);
    this.post(payerBank, "INTERBANK_OUT", amount, "TWD", ref);
    this.post(payeeBank, "INTERBANK_IN", amount, "TWD", ref);
  }

  /** Cross-currency between the bank's own reserves (FX desk conversion). */
  fxConvert(bank: string, sell: { currency: string; amount: number }, buy: { currency: string; amount: number }, ref: string): void {
    this.addReserve(bank, sell.currency, -sell.amount);
    this.addReserve(bank, buy.currency, buy.amount);
    this.post(bank, `FX_${sell.currency}_${buy.currency}`, sell.amount, sell.currency, ref);
  }

  hold(bank: string, accountId: string, ref: string, amount: number): void {
    const a = this.account(bank, accountId);
    if (a.holds[ref]) return;
    if (this.available(a) < amount) throw new HttpError(422, "CORE_INSUFFICIENT", `${a.owner} 可圈存餘額不足`);
    a.holds[ref] = amount;
  }

  releaseHold(bank: string, accountId: string, ref: string): void {
    delete this.account(bank, accountId).holds[ref];
  }

  setCbReserve(bank: string, amount: number): void {
    this.cbReserve.set(bank, amount);
  }

  cbReserveOf(bank: string): number {
    return this.cbReserve.get(bank) ?? 0;
  }

  private addReserve(bank: string, currency: string, delta: number) {
    const key = `${bank}|${currency}`;
    const next = (this.reserve.get(key) ?? 0) + delta;
    if (next < 0) throw new HttpError(409, "RESERVE_NEGATIVE", `${bank} ${currency} 代幣專戶不得為負`);
    this.reserve.set(key, next);
  }

  tokenReserve(bank: string, currency: string): number {
    return this.reserve.get(`${bank}|${currency}`) ?? 0;
  }

  entries(ref?: string) {
    return ref ? this.journal.filter((j) => j.ref.startsWith(ref)) : [...this.journal];
  }
}
