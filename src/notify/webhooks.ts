import { createHmac, randomUUID } from "node:crypto";
import type { AuditEntry, AuditLog } from "../audit/auditLog.js";
import { HttpError } from "../util.js";

/**
 * Outbound notifications (bank requirement R-15 「通知回傳」).
 *
 * Events are derived from the hash-chained audit trail, so every notification
 * points at an audit entry (seq + hash) the receiver can reconcile against.
 * Payloads are thin: they carry ids, amounts and the result; the receiver
 * fetches the full record with GET /api/v1/requests/{id} (OAuth 2.0).
 *
 * Signing follows the Standard Webhooks spec (https://www.standardwebhooks.com):
 *   webhook-id         unique per event, stable across retries (idempotency key)
 *   webhook-timestamp  unix seconds; receivers reject anything older than 5 min
 *   webhook-signature  "v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>"
 *
 * SSRF controls: subscriptions come from a mounted file (not from the API),
 * every URL must be https and its host must be on WEBHOOK_ALLOWED_HOSTS,
 * redirects are never followed, and each call has a short timeout.
 */

export const WEBHOOK_EVENTS = [
  "request.created",
  "request.approved",
  "request.rejected",
  "request.cancelled",
  "request.settled",
  "request.failed",
  "system.intake_paused",
  "system.intake_resumed",
  "batch.completed",
  "batch.failed",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookSubscription {
  id: string;
  url: string;
  /** "whsec_" + base64 of at least 24 random bytes. */
  secret: string;
  /** Event types, or ["*"] for all. */
  events: string[];
  description?: string;
}

export interface WebhookConfig {
  subscriptions: WebhookSubscription[];
  allowedHosts: string[];
  /** Tests and local demos only: allow http://127.0.0.1 / localhost receivers. */
  allowHttpLoopback?: boolean;
  timeoutMs?: number;
}

export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  createdAt: string;
  data: {
    requestId?: string;
    chain?: string;
    amount?: number;
    chainRef?: string;
    result: string;
    actor: string;
    detail?: string;
  };
  audit: { seq: number; hash: string };
}

export type DeliveryStatus = "PENDING" | "RETRYING" | "DELIVERED" | "DEAD";

export interface Delivery {
  id: string;
  eventId: string;
  eventType: WebhookEventType;
  subscriptionId: string;
  status: DeliveryStatus;
  attempts: number;
  createdAt: string;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  deliveredAt?: string;
  lastHttpStatus?: number;
  lastError?: string;
}

interface Pending extends Delivery {
  body: string;
}

/** Wait before attempt n+1 (Standard Webhooks style: fast first, then hours). */
export const DEFAULT_BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];
const KEEP = 5_000;

/** Maps an audit entry to a notification type, or undefined if it is not notified. */
export function eventFor(e: AuditEntry): WebhookEventType | undefined {
  switch (e.action) {
    case "REQUEST_CANCEL":
      return "request.cancelled";
    case "APPROVE":
      return e.result === "SUCCESS" ? "request.approved" : undefined;
    case "REJECT":
      return "request.rejected";
    case "SETTLED":
      return "request.settled";
    case "SETTLEMENT":
      return e.result === "FAILED" ? "request.failed" : undefined;
    case "KILL_SWITCH_ON":
      return "system.intake_paused";
    case "INVARIANT_CHECK":
      return e.result === "ALERT" ? "system.intake_paused" : undefined;
    case "KILL_SWITCH_OFF":
      return e.result === "SUCCESS" ? "system.intake_resumed" : undefined;
    case "BATCH_RUN":
      return e.result === "SUCCESS" ? "batch.completed" : "batch.failed";
    default:
      return e.action.startsWith("REQUEST_") && e.result === "SUCCESS" ? "request.created" : undefined;
  }
}

function secretBytes(encoded: string): Buffer {
  const prefix = "whsec_";
  if (!encoded.startsWith(prefix)) throw new Error("webhook secret must start with whsec_");
  const b = Buffer.from(encoded.slice(prefix.length), "base64");
  if (b.length < 24) throw new Error("webhook secret must hold at least 24 random bytes");
  return b;
}

/** Standard Webhooks signature header value for one message. */
export function sign(secret: string, id: string, timestamp: number, body: string): string {
  return "v1," + createHmac("sha256", secretBytes(secret)).update(`${id}.${timestamp}.${body}`).digest("base64");
}

/** Receiver-side check (used by tests and by the sample receiver in docs). */
export function verifySignature(secret: string, headers: Record<string, string | undefined>, body: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300): boolean {
  const id = headers["webhook-id"];
  const ts = Number(headers["webhook-timestamp"]);
  const sig = headers["webhook-signature"];
  if (!id || !sig || !Number.isFinite(ts) || Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = sign(secret, id, ts, body);
  return sig.split(" ").some((s) => s === expected);
}

export function validateSubscriptions(cfg: WebhookConfig): void {
  const ids = new Set<string>();
  const allowed = new Set(cfg.allowedHosts.map((h) => h.toLowerCase()));
  for (const s of cfg.subscriptions) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(s.id) || ids.has(s.id)) throw new Error(`webhook subscription id invalid or duplicated: ${s.id}`);
    ids.add(s.id);
    let u: URL;
    try {
      u = new URL(s.url);
    } catch {
      throw new Error(`webhook ${s.id}: invalid URL`);
    }
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol !== "https:" && !(cfg.allowHttpLoopback && loopback && u.protocol === "http:")) throw new Error(`webhook ${s.id}: URL must use https`);
    if (u.username || u.password) throw new Error(`webhook ${s.id}: credentials in URL are not allowed`);
    if (!allowed.has(u.hostname.toLowerCase())) throw new Error(`webhook ${s.id}: host ${u.hostname} is not in WEBHOOK_ALLOWED_HOSTS`);
    secretBytes(s.secret);
    if (!s.events.length || s.events.some((e) => e !== "*" && !(WEBHOOK_EVENTS as readonly string[]).includes(e))) throw new Error(`webhook ${s.id}: unknown event type`);
  }
}

export class WebhookDispatcher {
  private readonly deliveries: Pending[] = [];
  private readonly inflight = new Set<Promise<void>>();
  private readonly subs: Map<string, WebhookSubscription>;

  constructor(
    private readonly cfg: WebhookConfig,
    private readonly audit: AuditLog,
    private readonly opts: { fetchImpl?: typeof fetch; clock?: () => Date; backoffMs?: number[] } = {},
  ) {
    validateSubscriptions(cfg);
    this.subs = new Map(cfg.subscriptions.map((s) => [s.id, s]));
  }

  private now(): Date {
    return this.opts.clock ? this.opts.clock() : new Date();
  }

  private get backoff(): number[] {
    return this.opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  /** Subscribes to the audit trail. */
  attach(): void {
    this.audit.onAppend((e) => this.onAudit(e));
  }

  subscriptions(): Array<Omit<WebhookSubscription, "secret">> {
    return this.cfg.subscriptions.map(({ secret: _s, ...rest }) => rest);
  }

  onAudit(e: AuditEntry): void {
    const type = eventFor(e);
    if (!type) return;
    const event: WebhookEvent = {
      id: `evt_${e.hash.slice(0, 32)}`,
      type,
      createdAt: e.ts,
      data: { requestId: e.target, chain: e.chain, amount: e.amount, chainRef: e.chainRef, result: e.result, actor: e.actor, detail: e.detail },
      audit: { seq: e.seq, hash: e.hash },
    };
    const body = JSON.stringify(event);
    for (const s of this.cfg.subscriptions) {
      if (!s.events.includes("*") && !s.events.includes(type)) continue;
      const d: Pending = { id: `dlv-${randomUUID()}`, eventId: event.id, eventType: type, subscriptionId: s.id, status: "PENDING", attempts: 0, createdAt: this.now().toISOString(), body };
      this.deliveries.push(d);
      this.trim();
      this.track(this.attempt(d));
    }
  }

  private track(p: Promise<void>): void {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  private trim(): void {
    while (this.deliveries.length > KEEP) {
      const i = this.deliveries.findIndex((d) => d.status === "DELIVERED" || d.status === "DEAD");
      if (i < 0) break;
      this.deliveries.splice(i, 1);
    }
  }

  private async attempt(d: Pending): Promise<void> {
    const sub = this.subs.get(d.subscriptionId);
    if (!sub) return;
    const ts = Math.floor(this.now().getTime() / 1000);
    d.attempts += 1;
    d.lastAttemptAt = this.now().toISOString();
    d.nextAttemptAt = undefined;
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(sub.url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 5_000),
        headers: {
          "content-type": "application/json",
          "user-agent": "twdtd-webhooks/1",
          "webhook-id": d.eventId,
          "webhook-timestamp": String(ts),
          "webhook-signature": sign(sub.secret, d.eventId, ts, d.body),
        },
        body: d.body,
      });
      d.lastHttpStatus = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) {
        d.status = "DELIVERED";
        d.deliveredAt = this.now().toISOString();
        d.lastError = undefined;
        return;
      }
      d.lastError = `HTTP ${res.status}`;
    } catch (err) {
      d.lastHttpStatus = undefined;
      d.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
    const wait = this.backoff[d.attempts - 1];
    if (wait === undefined) {
      d.status = "DEAD";
      this.audit.append({
        actor: "SYSTEM", actorName: "通知服務", role: "system", action: "WEBHOOK_DELIVERY", result: "ALERT", target: d.eventId,
        detail: `通知 ${d.eventType} 送往 ${d.subscriptionId} 失敗 ${d.attempts} 次，已停止重送（${d.lastError}）；可由 API 重送`,
      });
      return;
    }
    d.status = "RETRYING";
    d.nextAttemptAt = new Date(this.now().getTime() + wait).toISOString();
  }

  /** Retries every delivery whose backoff has elapsed. Called by a timer. */
  async tick(): Promise<number> {
    const now = this.now().toISOString();
    const due = this.deliveries.filter((d) => d.status === "RETRYING" && d.nextAttemptAt && d.nextAttemptAt <= now);
    for (const d of due) this.track(this.attempt(d));
    await this.drain();
    return due.length;
  }

  /** Waits for the attempts in flight (tests, graceful shutdown). */
  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  list(filter: { status?: DeliveryStatus; limit?: number } = {}): Delivery[] {
    const rows = this.deliveries.filter((d) => !filter.status || d.status === filter.status);
    return rows
      .slice(-(filter.limit ?? 100))
      .reverse()
      .map(({ body: _b, ...rest }) => ({ ...rest }));
  }

  /** Manual redelivery (same event id, so the receiver can de-duplicate). */
  async redeliver(id: string, by: string): Promise<Delivery> {
    const d = this.deliveries.find((x) => x.id === id);
    if (!d) throw new HttpError(404, "NOT_FOUND", "查無此通知");
    if (d.status === "PENDING") throw new HttpError(409, "IN_FLIGHT", "通知傳送中");
    this.audit.append({ actor: by, role: "api-client", action: "WEBHOOK_REDELIVER", result: "INFO", target: d.eventId, detail: `重送通知 ${d.eventType} 至 ${d.subscriptionId}` });
    d.status = "PENDING";
    const p = this.attempt(d);
    this.track(p);
    await p;
    const { body: _b, ...rest } = d;
    return { ...rest };
  }
}
