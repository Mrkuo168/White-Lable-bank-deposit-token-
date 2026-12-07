import { describe, expect, it } from "vitest";
import { AuditLog, toCsv } from "../src/audit/auditLog.js";

describe("hash-chained audit trail", () => {
  const make = () => {
    const log = new AuditLog();
    log.append({ actor: "1000101", action: "REQUEST_MINT", result: "SUCCESS", amount: 100 });
    log.append({ actor: "1000102", action: "APPROVE", result: "SUCCESS", amount: 100 });
    log.append({ actor: "SYSTEM", action: "SETTLED", result: "SUCCESS", chainRef: "0xabc" });
    return log;
  };

  it("verifies an untouched chain", () => {
    const log = make();
    expect(log.verify()).toMatchObject({ ok: true, checked: 3 });
  });

  it("detects an edited amount", () => {
    const log = make();
    const rows = log.snapshot();
    rows[1].amount = 999;
    expect(log.verify(rows)).toMatchObject({ ok: false, brokenAt: 2 });
  });

  it("detects a deleted and a reordered entry", () => {
    const log = make();
    const rows = log.snapshot();
    expect(log.verify([rows[0], rows[2]]).ok).toBe(false);
    expect(log.verify([rows[1], rows[0], rows[2]]).ok).toBe(false);
  });

  it("entries are immutable", () => {
    const log = make();
    const [e] = log.list();
    expect(() => ((e as any).amount = 1)).toThrow();
  });

  it("exports CSV with BOM, Chinese headers and formula neutralisation", () => {
    const log = new AuditLog();
    log.append({ actor: "1000101", action: "X", result: "REFUSED", detail: '=HYPERLINK("http://evil")' });
    log.append({ actor: "1000101", action: "Y", result: "INFO", detail: "a,b\nc" });
    const csv = toCsv(log.list());
    expect(csv.startsWith("﻿序號,時間(UTC)")).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain('"a,b\nc"');
  });
});
