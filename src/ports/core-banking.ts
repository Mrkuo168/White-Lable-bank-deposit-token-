/**
 * CoreBankingPort — 支柱 A 帳務系統 (SA/SD v4 slides 5, 7, 22).
 *
 * The bank's core ledger stays the legal record of the deposit; the token is
 * the transfer instrument. Invariant per bank and currency:
 *     on-chain supply(deposit token) = token reserve account (代幣專戶)
 */

export interface CoreAccount {
  bank: string;
  id: string;
  owner: string;
  currency: string;
  balance: number;
  /** Earmarks (圈存) keyed by reference. */
  holds: Record<string, number>;
}

export interface CoreBankingPort {
  openAccount(bank: string, id: string, owner: string, currency: string, balance?: number): Promise<CoreAccount>;
  account(bank: string, id: string): Promise<CoreAccount>;
  available(bank: string, id: string): Promise<number>;
  hold(bank: string, accountId: string, ref: string, amount: number): Promise<void>;
  releaseHold(bank: string, accountId: string, ref: string): Promise<void>;
  /** 活存 → 代幣專戶 (before mint). Idempotent per ref. */
  toTokenReserve(bank: string, accountId: string, amount: number, ref: string): Promise<void>;
  /** 代幣專戶 → 活存 (after burn). Idempotent per ref. */
  fromTokenReserve(bank: string, accountId: string, amount: number, ref: string): Promise<void>;
  /** Reversal (saga ①): the ledger refused, put the deposit back. */
  reverseToDeposit(bank: string, accountId: string, amount: number, ref: string): Promise<void>;
  lendToTokenReserve(bank: string, currency: string, amount: number, ref: string): Promise<void>;
  repayFromTokenReserve(bank: string, currency: string, amount: number, ref: string): Promise<void>;
  interbankSettle(payerBank: string, payeeBank: string, amount: number, ref: string): Promise<void>;
  fxConvert(bank: string, sell: { currency: string; amount: number }, buy: { currency: string; amount: number }, ref: string): Promise<void>;
  tokenReserve(bank: string, currency: string): Promise<number>;
  cbReserveOf(bank: string): Promise<number>;
}
