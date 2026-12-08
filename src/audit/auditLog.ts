import { canonicalJson, sha256Hex } from "../util.js";

export type AuditResult = "SUCCESS" | "REFUSED" | "REJECTED" | "FAILED" | "ALERT" | "INFO";

export interface AuditInput {
  /** Employee id, or "SYSTEM" for platform actions. */
  actor: string;
  actorName?: string;
  role?: string;
  action: string;
  result: AuditResult;
  target?: string;
  amount?: number;
  chain?: string;
  /** Ledger transaction id: Besu tx hash or Canton updateId. */
  chainRef?: string;
  detail?: string;
  ip?: string;
  /**
   * Data change record (bank requirement R-19): the state before and after
   * the change. Both are part of the hashed entry, so they cannot be edited
   * afterwards without breaking the chain. `null` before = record created.
   */
  before?: unknown;
  after?: unknown;
}

export interface AuditEntry extends AuditInput {
  seq: number;
  ts: string;
  prevHash: string;
  hash: string;
}

export const GENESIS_HASH = "0".repeat(64);

function entryHash(e: Omit<AuditEntry, "hash">): string {
  return sha256Hex(e.prevHash + "|" + canonicalJson(e));
}

export interface AuditFilter {
  actor?: string;
  action?: string;
  result?: AuditResult;
  from?: string; // ISO date/time, inclusive
  to?: string; // ISO date/time, inclusive
  q?: string;
}

/**
 * Append-only, hash-chained audit trail. Each entry stores the previous
 * entry's hash and its own SHA-256 over (prevHash | canonical JSON), so any
 * edit, deletion or reordering breaks verification from that point on.
 * Production: also anchor the head hash periodically (e.g. to a WORM bucket
 * with retention lock, or to the ledger) so truncation of the tail is detectable.
 */
export class AuditLog {
  private readonly entries: AuditEntry[] = [];
  private readonly listeners: Array<(e: AuditEntry) => void> = [];

  constructor(private readonly clock: () => Date = () => new Date()) {}

  append(input: AuditInput): AuditEntry {
    const prev = this.entries[this.entries.length - 1];
    const base: Omit<AuditEntry, "hash"> = {
      ...stripUndefined(input),
      seq: this.entries.length + 1,
      ts: this.clock().toISOString(),
      prevHash: prev ? prev.hash : GENESIS_HASH,
    };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    this.entries.push(Object.freeze(entry) as AuditEntry);
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        /* a broken sink (metrics, SIEM shipper) must never block the audit trail */
      }
    }
    return entry;
  }

  /** Subscribes a sink (metrics, stdout JSON for Loki/Wazuh). */
  onAppend(fn: (e: AuditEntry) => void): void {
    this.listeners.push(fn);
  }

  head(): string {
    return this.entries.length ? this.entries[this.entries.length - 1].hash : GENESIS_HASH;
  }

  size(): number {
    return this.entries.length;
  }

  list(filter: AuditFilter = {}): AuditEntry[] {
    const q = filter.q?.toLowerCase();
    return this.entries.filter((e) => {
      if (filter.actor && e.actor !== filter.actor) return false;
      if (filter.action && e.action !== filter.action) return false;
      if (filter.result && e.result !== filter.result) return false;
      if (filter.from && e.ts < filter.from) return false;
      if (filter.to && e.ts > filter.to) return false;
      if (q && !JSON.stringify(e).toLowerCase().includes(q)) return false;
      return true;
    });
  }

  /** Recomputes the whole chain. Returns the first broken sequence number, if any. */
  verify(entries: readonly AuditEntry[] = this.entries): { ok: boolean; checked: number; brokenAt?: number; head: string } {
    let prevHash = GENESIS_HASH;
    for (let i = 0; i < entries.length; i++) {
      const { hash, ...rest } = entries[i];
      if (rest.prevHash !== prevHash || entryHash(rest) !== hash || rest.seq !== i + 1) {
        return { ok: false, checked: i, brokenAt: rest.seq, head: prevHash };
      }
      prevHash = hash;
    }
    return { ok: true, checked: entries.length, head: prevHash };
  }

  /** Test hook: returns a mutable copy of the raw entries. */
  snapshot(): AuditEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

const CSV_COLUMNS: Array<[keyof AuditEntry, string]> = [
  ["seq", "序號"],
  ["ts", "時間(UTC)"],
  ["actor", "員工代號"],
  ["actorName", "姓名"],
  ["role", "角色"],
  ["action", "動作"],
  ["result", "結果"],
  ["target", "對象"],
  ["amount", "金額(TWD)"],
  ["chain", "鏈"],
  ["chainRef", "帳本交易編號"],
  ["detail", "說明"],
  ["ip", "來源IP"],
  ["before", "變更前內容"],
  ["after", "變更後內容"],
  ["prevHash", "前一筆雜湊"],
  ["hash", "本筆雜湊"],
];

/**
 * CSV for internal audit (UTF-8 with BOM so Excel opens Chinese correctly).
 * Cells that a spreadsheet would treat as a formula are prefixed with an
 * apostrophe (CSV injection, OWASP).
 */
export function toCsv(entries: readonly AuditEntry[]): string {
  const cell = (v: unknown): string => {
    let s = v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.map(([, h]) => h).join(",")];
  for (const e of entries) lines.push(CSV_COLUMNS.map(([k]) => cell(e[k])).join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}
