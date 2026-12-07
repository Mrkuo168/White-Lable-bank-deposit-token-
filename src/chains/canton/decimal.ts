import { TOKEN_DECIMALS } from "../../util.js";

/**
 * Daml `Decimal` is Numeric 10. Token amounts are 18-decimal integers (same unit
 * as Token.sol on Besu). Conversion refuses amounts that would lose precision.
 */
export const DAML_SCALE = 10;

export function toDamlDecimal(raw: bigint): string {
  if (raw <= 0n) throw new Error("amount must be positive");
  const unit = 10n ** BigInt(TOKEN_DECIMALS - DAML_SCALE);
  if (raw % unit !== 0n) throw new Error(`amount ${raw} has more than ${DAML_SCALE} decimals`);
  const s = raw.toString().padStart(TOKEN_DECIMALS + 1, "0");
  const whole = s.slice(0, s.length - TOKEN_DECIMALS);
  const frac = s.slice(s.length - TOKEN_DECIMALS).replace(/0+$/, "");
  return `${whole}.${frac || "0"}`;
}

export function fromDamlDecimal(decimal: string): bigint {
  const negative = decimal.startsWith("-");
  const [whole, frac = ""] = (negative ? decimal.slice(1) : decimal).split(".");
  if (frac.length > TOKEN_DECIMALS) throw new Error(`too many decimals: ${decimal}`);
  const raw = BigInt((whole || "0") + frac.padEnd(TOKEN_DECIMALS, "0"));
  return negative ? -raw : raw;
}
