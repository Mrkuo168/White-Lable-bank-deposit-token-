import { HttpError } from "../util.js";

/**
 * Core deposit system as seen by the token platform. The mock keeps the
 * reserve account that backs issuance, the earmarks (圈存) taken before a mint
 * settles, and the tokenized deposit liability that must equal on-ledger supply.
 * Production: replace with the bank's core banking API (same method shape).
 */
export interface CoreBanking {
  earmark(ref: string, amount: number): void;
  confirmEarmark(ref: string): void;
  releaseEarmark(ref: string): void;
  creditRedemption(ref: string, amount: number): void;
  snapshot(): { reserve: number; earmarked: number; tokenizedLiability: number };
}

export class MockCoreBanking implements CoreBanking {
  private reserve: number;
  private liability = 0;
  private readonly holds = new Map<string, number>();

  constructor(initialReserve: number) {
    this.reserve = initialReserve;
  }

  earmark(ref: string, amount: number) {
    if (this.holds.has(ref)) return; // idempotent
    if (amount > this.reserve) throw new HttpError(409, "CORE_INSUFFICIENT", "核心系統準備帳戶餘額不足，無法圈存");
    this.reserve -= amount;
    this.holds.set(ref, amount);
  }

  confirmEarmark(ref: string) {
    const amount = this.holds.get(ref);
    if (amount === undefined) return;
    this.holds.delete(ref);
    this.liability += amount;
  }

  releaseEarmark(ref: string) {
    const amount = this.holds.get(ref);
    if (amount === undefined) return;
    this.holds.delete(ref);
    this.reserve += amount;
  }

  creditRedemption(_ref: string, amount: number) {
    this.liability -= amount;
    this.reserve += amount;
  }

  snapshot() {
    const earmarked = [...this.holds.values()].reduce((a, b) => a + b, 0);
    return { reserve: this.reserve, earmarked, tokenizedLiability: this.liability };
  }

  /** Test hook: simulates a liability break to exercise the invariant alarm. */
  tamperLiability(delta: number) {
    this.liability += delta;
  }
}
