import { describe, expect, it } from "vitest";
import { decimal, fromMinor, intentHash, LedgerIntent, toMinor, uuidv7, wholeUnits } from "../../src/ports/intent.js";

describe("CSI v2 intent (slide 20)", () => {
  it("UUIDv7 ids are time-ordered and well-formed", () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it("decimal strings with scale, no floating point", () => {
    expect(toMinor("1000000.00", 2)).toBe(100000000n);
    expect(fromMinor(123456n, 2)).toBe("1234.56");
    expect(fromMinor(-5n, 2)).toBe("-0.05");
    expect(decimal(30_000_000, 2)).toBe("30000000.00");
    expect(wholeUnits("42.00", 2)).toBe(42);
    expect(() => toMinor("1.001", 2)).toThrow(/too many decimals/);
    expect(() => toMinor("1e3", 2)).toThrow(/not a decimal/);
    expect(() => decimal(0.5, 2)).toThrow(/whole/);
  });

  it("intentHash is SHA-256 of canonical JSON: key order does not matter, any field change does", () => {
    const i: LedgerIntent = {
      intentId: "0190a000-0000-7000-8000-000000000000", businessRef: "R1", type: "MINT", asset: "TWDTD",
      legs: [{ from: "", to: "w:a", amount: "1.00", scale: 2 }], valueTime: "2026-12-08T00:00:00.000Z",
      expiresAt: "2026-12-08T00:10:00.000Z", ruleDecisionHash: "00", requiredCapabilities: ["TOKEN_BASIC"],
    };
    const reordered = JSON.parse(JSON.stringify({ ...i, asset: undefined, legs: undefined })) as LedgerIntent;
    Object.assign(reordered, { legs: i.legs, asset: i.asset });
    expect(intentHash(reordered)).toBe(intentHash(i));
    expect(intentHash({ ...i, legs: [{ ...i.legs[0], amount: "1.01" }] })).not.toBe(intentHash(i));
    expect(intentHash(i)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("carries no chain id and no EIP-712 domain (D-4)", () => {
    const keys = ["intentId", "businessRef", "type", "asset", "legs", "contract", "valueTime", "expiresAt", "ruleDecisionHash", "requiredCapabilities", "memo"];
    const sample: Record<keyof LedgerIntent, true> = { intentId: true, businessRef: true, type: true, asset: true, legs: true, contract: true, valueTime: true, expiresAt: true, ruleDecisionHash: true, requiredCapabilities: true, memo: true };
    expect(Object.keys(sample).sort()).toEqual(keys.sort());
  });
});
