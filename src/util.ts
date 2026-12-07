import { randomBytes, createHash } from "node:crypto";

export const TOKEN_DECIMALS = 18;
const UNIT = 10n ** BigInt(TOKEN_DECIMALS);

/** Whole TWD (NT$1 = 1 token) to 18-decimal token units. */
export function twdToRaw(twd: number | bigint): bigint {
  return BigInt(twd) * UNIT;
}

/** 18-decimal token units to whole TWD (the demo only moves whole dollars). */
export function rawToTwd(raw: bigint): number {
  return Number(raw / UNIT);
}

export function randomHex(bytes: number): string {
  return "0x" + randomBytes(bytes).toString("hex");
}

export function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/** JSON with sorted keys, so hashes do not depend on property order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]));
    }
    return v;
  });
}

export function formatTwd(n: number): string {
  return "NT$" + n.toLocaleString("en-US");
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}
