import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "../util.js";

/**
 * CSI v2 — the chain-agnostic intent (SA/SD v4 slide 20).
 *
 * L3 only ever produces a `LedgerIntent`: logical asset, logical parties and
 * decimal-string amounts. Which ledger it lands on is decided by the asset
 * binding in L1; the chain-native encoding is produced by `LedgerPort.prepare`.
 * There is no EIP-712 here and no chainId (D-4): the key pillar signs the
 * chain-native transaction after checking it against this intent.
 */

export type IntentType = "MINT" | "BURN" | "TRANSFER" | "ATOMIC" | "CONTRACT_CALL";

/** Logical party (customer, bank, contract). L1 resolves it to a native id. */
export type PartyRef = string;
/** Logical asset, e.g. "TWDTD". */
export type AssetId = string;

/** Decimal amount as a string, e.g. "1000000.00", with its scale. */
export interface Amount {
  amount: string;
  scale: number;
}

export interface IntentLeg extends Amount {
  /** Empty for MINT. */
  from: PartyRef;
  /** Empty for BURN. */
  to: PartyRef;
  /**
   * Asset of this leg when it differs from `intent.asset` (multi-asset DvP /
   * PvP). Extension of slide 20, which shows one asset per intent.
   */
  asset?: AssetId;
}

export interface ContractCall {
  specId: string;
  version: string;
  call: string;
  args: Record<string, string>;
}

export interface LedgerIntent {
  /** UUIDv7: global idempotency key. */
  intentId: string;
  /** Bank business reference (never reused). */
  businessRef: string;
  type: IntentType;
  asset: AssetId;
  legs: IntentLeg[];
  contract?: ContractCall;
  valueTime: string;
  expiresAt: string;
  /** Compliance pillar decision hash (GL1 compliance proof). */
  ruleDecisionHash: string;
  /** Capabilities L1 must declare to run this intent (P7). */
  requiredCapabilities: string[];
  /** Free text kept with the ledger event (not signed semantics). */
  memo?: string;
}

/** intentHash = SHA-256(canonicalJSON(intent)), hex. Approvers sign this. */
export function intentHash(intent: LedgerIntent): string {
  return createHash("sha256").update(canonicalJson(intent)).digest("hex");
}

/** RFC 9562 UUIDv7 (48-bit ms timestamp + random). */
export function uuidv7(now: number = Date.now()): string {
  const b = randomBytes(16);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// --- decimal helpers (no floating point at the port boundary) ---------------

/** Plain character scan (no regex on caller-supplied input). */
function isDecimal(s: string): boolean {
  if (typeof s !== "string" || s.length === 0 || s.length > 80) return false;
  let i = s[0] === "-" ? 1 : 0;
  let digits = 0;
  let dot = false;
  let fracDigits = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      if (dot) fracDigits++;
      else digits++;
    } else if (c === 46 && !dot && digits > 0) dot = true;
    else return false;
  }
  return digits > 0 && (!dot || fracDigits > 0);
}

/** Decimal string → integer minor units at `scale`. Rejects excess precision. */
export function toMinor(amount: string, scale: number): bigint {
  if (!isDecimal(amount)) throw new Error(`not a decimal: ${amount}`);
  const neg = amount.startsWith("-");
  const [i, f = ""] = (neg ? amount.slice(1) : amount).split(".");
  if (f.length > scale && [...f.slice(scale)].some((ch) => ch !== "0")) throw new Error(`too many decimals for scale ${scale}: ${amount}`);
  const v = BigInt(i + f.slice(0, scale).padEnd(scale, "0"));
  return neg ? -v : v;
}

/** Integer minor units → decimal string at `scale`. */
export function fromMinor(v: bigint, scale: number): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(scale + 1, "0");
  const out = scale ? `${s.slice(0, -scale)}.${s.slice(-scale)}` : s;
  return neg ? `-${out}` : out;
}

/** Whole-unit business amount (L3 number) → decimal string at `scale`. */
export function decimal(n: number | bigint, scale: number): string {
  if (typeof n === "number" && !Number.isSafeInteger(n)) throw new Error(`amount must be a whole number: ${n}`);
  return fromMinor(BigInt(n) * 10n ** BigInt(scale), scale);
}

/** Decimal string → whole units (L3 number). Throws if it has a fraction. */
export function wholeUnits(amount: string, scale: number): number {
  const minor = toMinor(amount, scale);
  const unit = 10n ** BigInt(scale);
  if (minor % unit !== 0n) throw new Error(`not a whole amount: ${amount}`);
  return Number(minor / unit);
}
