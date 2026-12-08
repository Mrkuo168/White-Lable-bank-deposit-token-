import type { CoreAccount, CoreBankingPort } from "../../ports/core-banking.js";
import { HttpError } from "../../util.js";

/**
 * 支柱 A 帳務系統 — simulated core banking behind CoreBankingPort.
 *
 * Each bank keeps customers' demand deposits and a "token reserve" account
 * (代幣專戶科目): converting deposits into deposit tokens moves money from the
 * customer's demand account into the reserve; redeeming moves it back. The
 * deposit stays the bank's liability the whole time, so
 *
 *     supply(deposit token of bank B, currency C) = tokenReserve(B, C)
 *
 * is reconciled after every scenario (slide 22, hourly tier). Interbank
 * settlement moves central-bank reserve balances (FISC wholesale settlement).
 */
export class SimCoreBanking implements CoreBankingPort {
  private readonly accounts = new Map<string, CoreAccount>();
  private readonly reserve = new Map<string, number>(); // bank|ccy -> tokenized liability
  private readonly cbReserve = new Map<string, number>(); // bank -> central bank reserve (TWD)
  private readonly journal: Array<{ ts: string; bank: string; entry: string; amount: number; currency: string; ref: string }> = [];

  constructor(private readonly clock: () => Date = () => new Date()) {}

  private k(bank: string, id: string) {
    return `${bank}|${id}`;
  }

  private acct(bank: string, id: string): CoreAccount {
    const a = this.accounts.get(this.k(bank, id));
    if (!a) throw new HttpError(404, "UNKNOWN_ACCOUNT", `核心帳戶不存在 ${bank}/${id}`);
    return a;
  }

  private avail(a: CoreAccount): number {
    return a.balance - Object.values(a.holds).reduce((s, v) => s + v, 0);
  }

  private post(bank: string, entry: string, amount: number, currency: string, ref: string) {
    this.journal.push({ ts: this.clock().toISOString(), bank, entry, amount, currency, ref });
  }

  private posted(ref: string, entry: string) {
    return this.journal.some((j) => j.ref === ref && j.entry === entry);
  }

  private addReserve(bank: string, currency: string, delta: number) {
    const key = `${bank}|${currency}`;
    const next = (this.reserve.get(key) ?? 0) + delta;
    if (next < 0) throw new HttpError(409, "RESERVE_NEGATIVE", `${bank} ${currency} 代幣專戶不得為負`);
    this.reserve.set(key, next);
  }

  async openAccount(bank: string, id: string, owner: string, currency: string, balance = 0): Promise<CoreAccount> {
    const key = this.k(bank, id);
    if (!this.accounts.has(key)) this.accounts.set(key, { bank, id, owner, currency, balance, holds: {} });
    return { ...this.accounts.get(key)! };
  }

  async account(bank: string, id: string): Promise<CoreAccount> {
    const a = this.acct(bank, id);
    return { ...a, holds: { ...a.holds } };
  }

  async available(bank: string, id: string): Promise<number> {
    return this.avail(this.acct(bank, id));
  }

  async hold(bank: string, accountId: string, ref: string, amount: number): Promise<void> {
    const a = this.acct(bank, accountId);
    if (a.holds[ref]) return;
    if (this.avail(a) < amount) throw new HttpError(422, "CORE_INSUFFICIENT", `${a.owner} 可圈存餘額不足`);
    a.holds[ref] = amount;
  }

  async releaseHold(bank: string, accountId: string, ref: string): Promise<void> {
    delete this.acct(bank, accountId).holds[ref];
  }

  async toTokenReserve(bank: string, accountId: string, amount: number, ref: string): Promise<void> {
    if (this.posted(ref, "TO_TOKEN_RESERVE")) return;
    const a = this.acct(bank, accountId);
    if (this.avail(a) < amount) throw new HttpError(422, "CORE_INSUFFICIENT", `${a.owner} 活存可用餘額不足`);
    a.balance -= amount;
    this.addReserve(bank, a.currency, amount);
    this.post(bank, "TO_TOKEN_RESERVE", amount, a.currency, ref);
  }

  async fromTokenReserve(bank: string, accountId: string, amount: number, ref: string): Promise<void> {
    if (this.posted(ref, "FROM_TOKEN_RESERVE")) return;
    const a = this.acct(bank, accountId);
    this.addReserve(bank, a.currency, -amount);
    a.balance += amount;
    this.post(bank, "FROM_TOKEN_RESERVE", amount, a.currency, ref);
  }

  async reverseToDeposit(bank: string, accountId: string, amount: number, ref: string): Promise<void> {
    if (!this.posted(ref, "TO_TOKEN_RESERVE") || this.posted(ref, "REVERSAL")) return;
    const a = this.acct(bank, accountId);
    this.addReserve(bank, a.currency, -amount);
    a.balance += amount;
    this.post(bank, "REVERSAL", amount, a.currency, ref);
  }

  async lendToTokenReserve(bank: string, currency: string, amount: number, ref: string): Promise<void> {
    this.addReserve(bank, currency, amount);
    this.post(bank, "LOAN_TO_TOKEN_RESERVE", amount, currency, ref);
  }

  async repayFromTokenReserve(bank: string, currency: string, amount: number, ref: string): Promise<void> {
    this.addReserve(bank, currency, -amount);
    this.post(bank, "LOAN_REPAID_FROM_TOKEN_RESERVE", amount, currency, ref);
  }

  async interbankSettle(payerBank: string, payeeBank: string, amount: number, ref: string): Promise<void> {
    if (this.posted(ref, "INTERBANK_OUT")) return;
    const cb = this.cbReserve.get(payerBank) ?? 0;
    if (cb < amount) throw new HttpError(422, "CB_RESERVE_SHORT", `${payerBank} 央行準備金不足`);
    this.cbReserve.set(payerBank, cb - amount);
    this.cbReserve.set(payeeBank, (this.cbReserve.get(payeeBank) ?? 0) + amount);
    this.addReserve(payerBank, "TWD", -amount);
    this.addReserve(payeeBank, "TWD", amount);
    this.post(payerBank, "INTERBANK_OUT", amount, "TWD", ref);
    this.post(payeeBank, "INTERBANK_IN", amount, "TWD", ref);
  }

  async fxConvert(bank: string, sell: { currency: string; amount: number }, buy: { currency: string; amount: number }, ref: string): Promise<void> {
    this.addReserve(bank, sell.currency, -sell.amount);
    this.addReserve(bank, buy.currency, buy.amount);
    this.post(bank, `FX_${sell.currency}_${buy.currency}`, sell.amount, sell.currency, ref);
  }

  async tokenReserve(bank: string, currency: string): Promise<number> {
    return this.reserve.get(`${bank}|${currency}`) ?? 0;
  }

  async cbReserveOf(bank: string): Promise<number> {
    return this.cbReserve.get(bank) ?? 0;
  }

  // --- simulator administration (not part of the port) ---------------------------

  setCbReserve(bank: string, amount: number): void {
    this.cbReserve.set(bank, amount);
  }

  entries(ref?: string) {
    return ref ? this.journal.filter((j) => j.ref.startsWith(ref)) : [...this.journal];
  }
}
