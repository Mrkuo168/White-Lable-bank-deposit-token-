import { HttpError } from "../util.js";
import { Asset, LedgerWallet, TransferPolicy } from "./ledger.js";

/**
 * Credential registry = the allowlist contract (scenario 01).
 *
 * A credential is non-transferable: it is bound to one wallet and records only
 * the eligibility attributes a counterparty contract needs (tier, single-payment
 * limit, expiry), not the customer's personal data.
 */
export type Tier = "BASIC" | "STANDARD" | "ENHANCED" | "INSTITUTION";

export const TIER_LIMIT: Record<Tier, number> = {
  BASIC: 50_000,
  STANDARD: 2_000_000,
  ENHANCED: 50_000_000,
  INSTITUTION: 5_000_000_000,
};

export interface Credential {
  id: string;
  subject: string;
  wallet: string;
  tier: Tier;
  /** Max single inbound/outbound movement of a deposit token. */
  perTxLimit: number;
  issuedAt: string;
  expiresAt: string;
  revoked: boolean;
  /** Free-form eligibility flags (e.g. PROFESSIONAL_INVESTOR, MERCHANT). */
  flags: string[];
}

export class CredentialRegistry implements TransferPolicy {
  private readonly byWallet = new Map<string, Credential>();
  private seq = 0;

  constructor(private readonly clock: () => Date = () => new Date()) {}

  issue(input: { subject: string; wallet: string; tier: Tier; validDays?: number; flags?: string[] }): Credential {
    const existing = this.byWallet.get(input.wallet);
    if (existing && !existing.revoked && existing.subject !== input.subject) {
      throw new HttpError(409, "WALLET_BOUND", "錢包已綁定其他持有人的憑證，憑證不可轉讓");
    }
    const now = this.clock();
    const c: Credential = {
      id: `VC-${String(++this.seq).padStart(5, "0")}`,
      subject: input.subject,
      wallet: input.wallet,
      tier: input.tier,
      perTxLimit: TIER_LIMIT[input.tier],
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + (input.validDays ?? 365) * 86_400_000).toISOString(),
      revoked: false,
      flags: input.flags ?? [],
    };
    this.byWallet.set(input.wallet, c);
    return c;
  }

  revoke(wallet: string): void {
    const c = this.byWallet.get(wallet);
    if (c) c.revoked = true;
  }

  get(wallet: string): Credential | undefined {
    return this.byWallet.get(wallet);
  }

  /** Returns why the wallet may not move `amount`, or undefined if it may. */
  refusal(wallet: string, amount: number, flag?: string): string | undefined {
    const c = this.byWallet.get(wallet);
    if (!c) return "錢包未持有效憑證（不在白名單）";
    if (c.revoked) return "憑證已撤銷";
    if (Date.parse(c.expiresAt) < this.clock().getTime()) return "憑證已過期";
    if (amount > c.perTxLimit) return `超過憑證等級 ${c.tier} 單筆上限 ${c.perTxLimit.toLocaleString("en-US")}`;
    if (flag && !c.flags.includes(flag)) return `憑證缺少資格 ${flag}`;
    return undefined;
  }

  /** Scenario contract check: refuse with 403 if the credential does not allow it. */
  require(wallet: string, amount: number, flag?: string): Credential {
    const why = this.refusal(wallet, amount, flag);
    if (why) throw new HttpError(403, "CREDENTIAL_REFUSED", why);
    return this.byWallet.get(wallet)!;
  }

  checkReceiver(w: LedgerWallet, asset: Asset, amount: number): void {
    // Bank and issuer treasury wallets are the bank's own books, not customers.
    if (w.kind === "BANK" || w.kind === "ISSUER") return;
    const why = this.refusal(w.id, amount);
    if (why) throw new HttpError(403, "NOT_ALLOWLISTED", `${w.id} 不得收受 ${asset.id}：${why}`);
  }

  all(): Credential[] {
    return [...this.byWallet.values()];
  }
}
