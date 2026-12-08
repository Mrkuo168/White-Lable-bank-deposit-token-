import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

/**
 * Write-once archive (bank requirement R-27, house keeping).
 *
 * Every archive file is written once and never changed; its SHA-256 and record
 * count go to manifest.jsonl. verify() recomputes every hash, so a changed or
 * missing file is detected. In production ARCHIVE_DIR is a volume synced to an
 * object store with a retention lock (S3 Object Lock, GCS Bucket Lock, Azure
 * immutable blob, or an on-prem WORM share) for the retention period (default
 * 10 years); deletion after that period is done by the storage lifecycle rule,
 * never by the application.
 */

export interface ManifestEntry {
  file: string;
  kind: "requests" | "audit" | "anchor";
  records: number;
  sha256: string;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export class ArchiveStore {
  constructor(readonly dir: string, private readonly clock: () => Date = () => new Date()) {}

  private path(rel: string): string {
    const p = normalize(join(this.dir, rel));
    if (!p.startsWith(normalize(this.dir) + sep)) throw new Error("archive path escapes ARCHIVE_DIR");
    return p;
  }

  /** Writes a new JSONL file (fails if it exists) and records it in the manifest. */
  writeOnce(rel: string, kind: ManifestEntry["kind"], records: unknown[], meta?: Record<string, unknown>): ManifestEntry {
    const p = this.path(rel);
    if (existsSync(p)) throw new Error(`archive file already exists: ${rel}`);
    mkdirSync(dirname(p), { recursive: true });
    const body = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(p, body, { flag: "wx", mode: 0o440 });
    const entry: ManifestEntry = { file: rel, kind, records: records.length, sha256: createHash("sha256").update(body).digest("hex"), createdAt: this.clock().toISOString(), meta };
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(join(this.dir, "manifest.jsonl"), JSON.stringify(entry) + "\n");
    return entry;
  }

  manifest(): ManifestEntry[] {
    const p = join(this.dir, "manifest.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  verify(): { ok: boolean; files: number; problems: string[] } {
    const problems: string[] = [];
    const m = this.manifest();
    for (const e of m) {
      const p = this.path(e.file);
      if (!existsSync(p)) {
        problems.push(`${e.file}: missing`);
        continue;
      }
      const h = createHash("sha256").update(readFileSync(p)).digest("hex");
      if (h !== e.sha256) problems.push(`${e.file}: sha256 mismatch`);
    }
    return { ok: problems.length === 0, files: m.length, problems };
  }

  read<T = any>(rel: string): T[] {
    return readFileSync(this.path(rel), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  /** Finds an archived request by id (manifest meta lists the ids per file). */
  findRequest(id: string): any | undefined {
    for (const e of this.manifest()) {
      if (e.kind !== "requests" || !(e.meta?.ids as string[] | undefined)?.includes(id)) continue;
      return this.read(e.file).find((r: any) => r.id === id);
    }
    return undefined;
  }
}
