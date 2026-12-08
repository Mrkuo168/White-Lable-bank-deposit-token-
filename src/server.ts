import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { App, createApp } from "./app.js";
import { AuditFilter, AuditResult, toCsv } from "./audit/auditLog.js";
import { Session } from "./auth/authService.js";
import { Entitlement, ROLE_LABEL } from "./auth/roles.js";
import { loadConfig } from "./config.js";
import { REQUEST_LABEL, RequestStatus } from "./domain/operations.js";
import { HttpError } from "./util.js";
import { securityOverview } from "./security/overview.js";
import { API_SCOPES, ApiClient, ApiScope } from "./auth/apiClient.js";
import { Trigger } from "./batch/runner.js";
import { openApiDocument } from "./api/openapi.js";
import type { DeliveryStatus } from "./notify/webhooks.js";
import { runScenario, scenarioCatalog } from "./apps/scenarios.js";

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const MAX_BODY = 16 * 1024;

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  ip: string;
  session?: Session;
  body?: any;
  /** Set for /api/v1 calls authenticated with an OAuth 2.0 bearer token. */
  client?: ApiClient;
}

/** Loads web/ once at startup: only these files are ever served (no path traversal). */
function loadStatic(): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const name of readdirSync(WEB_DIR)) {
    const type = MIME[extname(name)];
    if (type) files.set("/" + name, { body: readFileSync(join(WEB_DIR, name)), type });
  }
  return files;
}

function securityHeaders(res: ServerResponse, secure: boolean) {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "TOO_LARGE", "請求內容過大");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "BAD_JSON", "JSON 格式錯誤");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "BAD_JSON", "請求內容須為 JSON 物件");
  return parsed;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Fixed-window limiter per key (login endpoints). */
class RateLimiter {
  private readonly hits = new Map<string, { n: number; reset: number }>();
  constructor(private readonly max: number, private readonly windowMs: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.reset < now) {
      this.hits.set(key, { n: 1, reset: now + this.windowMs });
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k);
      return true;
    }
    h.n += 1;
    return h.n <= this.max;
  }
}

export function buildHandler(app: App) {
  const files = loadStatic();
  const cfg = app.config;
  const cookieName = cfg.cookieSecure ? "__Host-sid" : "sid";
  const loginLimiter = new RateLimiter(30, 60_000);
  // Any state-changing call, per source IP (scripted abuse of a stolen session).
  const writeLimiter = new RateLimiter(cfg.writeRatePerMin, 60_000);
  // System-to-system API, per authenticated client.
  const apiLimiter = new RateLimiter(600, 60_000);
  const REJECT_REASON: Record<string, string> = {
    CSRF: "csrf", RATE_LIMIT: "rate_limit", LOCKED: "lockout", FORBIDDEN: "forbidden", UNAUTHENTICATED: "unauthenticated",
    TOO_LARGE: "too_large", BAD_JSON: "bad_json", API_UNAUTHENTICATED: "api_unauthenticated", API_FORBIDDEN: "api_forbidden", METHOD: "method", NOT_FOUND: "not_found", SOD_SELF_APPROVAL: "sod",
    STEP_UP_FAILED: "step_up", PRECHECK_FAILED: "precheck",
  };


  const setSessionCookie = (res: ServerResponse, value: string, maxAgeSec: number) => {
    const attrs = [`${cookieName}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`];
    if (cfg.cookieSecure) attrs.push("Secure");
    res.setHeader("Set-Cookie", attrs.join("; "));
  };

  const need = (ctx: Ctx, e?: Entitlement): Session => {
    if (!ctx.session) throw new HttpError(401, "UNAUTHENTICATED", "請先登入（或已閒置逾時）");
    if (e && !ctx.session.entitlements.includes(e)) {
      app.audit.append({ actor: ctx.session.empId, actorName: ctx.session.name, role: ctx.session.role, action: "ACCESS_DENIED", result: "REFUSED", detail: `${ctx.url.pathname} 需要 ${e}`, ip: ctx.ip });
      throw new HttpError(403, "FORBIDDEN", "您的 PAM 角色無此權限");
    }
    return ctx.session;
  };

  const actor = (s: Session, ip: string) => ({ empId: s.empId, name: s.name, role: s.role, entitlements: s.entitlements, ip });

  const publicSession = (s: Session) => ({
    empId: s.empId, name: s.name, unit: s.unit, title: s.title, role: s.role, roleLabel: s.roleLabel,
    entitlements: s.entitlements, groups: s.groups, expiresAt: s.expiresAt, jitReason: s.jitReason,
    idleTimeoutMs: app.auth.cfg.idleTimeoutMs,
  });

  type Handler = (ctx: Ctx, params: string[]) => Promise<unknown> | unknown;
  // Routes are matched segment by segment; ":param" segments accept [A-Za-z0-9-] only.
  const routes: Array<[string, string[], Handler]> = [];
  const route = (method: string, pattern: string, h: Handler) => routes.push([method, pattern.split("/"), h]);
  const SAFE_PARAM = /^[A-Za-z0-9-]{1,64}$/;
  const matchRoute = (segments: string[], path: string): string[] | undefined => {
    const parts = path.split("/");
    if (parts.length !== segments.length) return undefined;
    const params: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = segments[i];
      if (seg.startsWith(":")) {
        if (!SAFE_PARAM.test(parts[i])) return undefined;
        params.push(parts[i]);
      } else if (seg !== parts[i]) return undefined;
    }
    return params;
  };

  // --- public ---------------------------------------------------------------
  route("GET", "/api/health", () => ({ ok: true }));

  route("GET", "/api/config", () => ({
    demoMode: cfg.demoMode,
    pamProvider: app.pam.name,
    groupPrefix: cfg.pam.groupPrefix,
    roles: ROLE_LABEL,
    demoStaff: cfg.demoMode && "all" in app.pam ? (app.pam as any).all().map((e: any) => ({ empId: e.empId, name: e.name, unit: e.unit, title: e.title, status: e.status, groups: e.groups })) : [],
  }));

  route("POST", "/api/auth/login", async (ctx) => {
    const b = ctx.body;
    return app.auth.login(b.method, String(b.empId ?? ""), String(b.secret ?? ""), ctx.ip);
  });

  route("POST", "/api/auth/otp", async (ctx) => {
    const r = await app.auth.verifyOtp(String(ctx.body.ticket ?? ""), String(ctx.body.code ?? ""), ctx.ip);
    if (r.session) setSessionCookie(ctx.res, r.session.id, Math.floor(app.auth.cfg.idleTimeoutMs / 1000) * 8);
    return { pam: r.pam, decision: r.decision, ticket: r.ticket, session: r.session ? publicSession(r.session) : undefined };
  });

  route("POST", "/api/auth/jit", async (ctx) => {
    const s = app.auth.requestJit(String(ctx.body.ticket ?? ""), String(ctx.body.reason ?? ""), Number(ctx.body.minutes), ctx.ip);
    setSessionCookie(ctx.res, s.id, Math.floor((s.expiresAt! - Date.now()) / 1000));
    return { session: publicSession(s) };
  });

  route("POST", "/api/auth/logout", (ctx) => {
    app.auth.logout(ctx.session?.id, ctx.ip);
    setSessionCookie(ctx.res, "", 0);
    return { ok: true };
  });

  /** Demo only: reveals the current OTP for a pending login, standing in for the phone push. */
  route("POST", "/api/demo/otp", (ctx) => {
    if (!cfg.demoMode) throw new HttpError(404, "NOT_FOUND", "Not found");
    const empId = app.auth.ticketEmp(String(ctx.body.ticket ?? ""));
    return { code: app.otp.current(empId) };
  });

  route("POST", "/api/demo/step-up-otp", (ctx) => {
    if (!cfg.demoMode) throw new HttpError(404, "NOT_FOUND", "Not found");
    const s = need(ctx, "APPROVE");
    return { code: app.otp.current(s.empId) };
  });

  // --- authenticated ----------------------------------------------------------
  route("GET", "/api/me", (ctx) => ({ session: ctx.session ? publicSession(ctx.session) : null }));

  route("GET", "/api/overview", async (ctx) => {
    need(ctx, "CUSTODY_VIEW");
    const rec = await app.ops.reconcile();
    const statuses = await Promise.all(app.router.chains().map((c) => app.router.route(c).adapter.status()));
    return {
      reconciliation: rec,
      core: app.core.snapshot(),
      intakePaused: app.ops.intakePaused,
      pauseReason: app.ops.pauseReason,
      chains: statuses,
      wallets: await app.ops.walletBalances(),
      pendingCount: app.ops.list({ status: "PENDING_APPROVAL" }).length,
      recent: app.ops.list().slice(0, 8),
      limits: app.ops.limits,
    };
  });

  route("GET", "/api/requests", (ctx) => {
    const s = need(ctx);
    if (!s.entitlements.some((e) => e.startsWith("REQUEST_") || e === "APPROVE" || e === "AUDIT_READ")) throw new HttpError(403, "FORBIDDEN", "您的 PAM 角色無此權限");
    const status = ctx.url.searchParams.get("status") as RequestStatus | null;
    const mine = ctx.url.searchParams.get("mine") === "1";
    return { requests: app.ops.list({ status: status ?? undefined, makerEmp: mine ? s.empId : undefined }), labels: REQUEST_LABEL };
  });

  route("POST", "/api/requests/precheck", async (ctx) => {
    const s = need(ctx);
    const input = app.ops.normalize(ctx.body);
    return { checks: await app.ops.precheck(input, actor(s, ctx.ip)) };
  });

  route("POST", "/api/requests", async (ctx) => {
    const s = need(ctx);
    return { request: await app.ops.create(actor(s, ctx.ip), ctx.body) };
  });

  route("POST", "/api/requests/:id/approve", async (ctx, [id]) => {
    const s = need(ctx, "APPROVE");
    const ok = app.auth.verifyStepUp(s, String(ctx.body.otp ?? ""));
    return { request: await app.ops.approve(actor(s, ctx.ip), id, ok) };
  });

  route("POST", "/api/requests/:id/reject", async (ctx, [id]) => {
    const s = need(ctx, "APPROVE");
    return { request: await app.ops.reject(actor(s, ctx.ip), id, String(ctx.body.reason ?? "")) };
  });

  route("POST", "/api/requests/:id/cancel", async (ctx, [id]) => {
    const s = need(ctx);
    return { request: await app.ops.cancel(actor(s, ctx.ip), id) };
  });

  const auditFilter = (u: URL): AuditFilter => ({
    actor: u.searchParams.get("actor") || undefined,
    action: u.searchParams.get("action") || undefined,
    result: (u.searchParams.get("result") as AuditResult) || undefined,
    from: u.searchParams.get("from") || undefined,
    to: u.searchParams.get("to") || undefined,
    q: u.searchParams.get("q")?.slice(0, 100) || undefined,
  });

  route("GET", "/api/audit", (ctx) => {
    const s = need(ctx, "AUDIT_READ");
    const filter = auditFilter(ctx.url);
    const entries = app.audit.list(filter);
    app.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "AUDIT_VIEW", result: "INFO", detail: `查詢 ${entries.length} 筆；條件 ${JSON.stringify(filter)}`, ip: ctx.ip });
    return { entries: entries.slice(-500).reverse(), total: entries.length, head: app.audit.head() };
  });

  route("GET", "/api/audit/verify", (ctx) => {
    const s = need(ctx, "AUDIT_READ");
    const v = app.audit.verify();
    app.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "AUDIT_VERIFY", result: v.ok ? "SUCCESS" : "ALERT", detail: v.ok ? `雜湊鏈完整，共 ${v.checked} 筆` : `雜湊鏈於第 ${v.brokenAt} 筆斷裂`, ip: ctx.ip });
    return v;
  });

  route("GET", "/api/audit/export.csv", (ctx) => {
    const s = need(ctx, "AUDIT_EXPORT");
    const filter = auditFilter(ctx.url);
    const entries = app.audit.list(filter);
    app.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "AUDIT_EXPORT", result: "SUCCESS", detail: `匯出 ${entries.length} 筆 CSV；條件 ${JSON.stringify(filter)}`, ip: ctx.ip });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
    ctx.res.statusCode = 200;
    ctx.res.setHeader("Content-Type", "text/csv; charset=utf-8");
    ctx.res.setHeader("Content-Disposition", `attachment; filename="audit-trail-${stamp}.csv"`);
    ctx.res.setHeader("Cache-Control", "no-store");
    ctx.res.end(toCsv(entries));
    return undefined;
  });

  // --- security operations ------------------------------------------------------
  route("GET", "/api/security/overview", async (ctx) => {
    need(ctx, "SECURITY_VIEW");
    return securityOverview(app);
  });

  route("POST", "/api/security/kill-switch", async (ctx) => {
    const s = need(ctx, "KILL_SWITCH");
    if (ctx.body.action === "pause") app.ops.killSwitch(actor(s, ctx.ip), String(ctx.body.reason ?? ""));
    else if (ctx.body.action === "resume") await app.ops.resume(actor(s, ctx.ip), String(ctx.body.reason ?? ""));
    else throw new HttpError(400, "BAD_ACTION", "action 須為 pause 或 resume");
    return { paused: app.ops.intakePaused, reason: app.ops.pauseReason, pause: app.ops.pause };
  });

  // --- batch jobs and archive (R-26, R-27) ----------------------------------------
  route("GET", "/api/batch", (ctx) => {
    const s = need(ctx);
    if (!s.entitlements.some((e) => e === "SYSTEM_VIEW" || e === "AUDIT_READ")) throw new HttpError(403, "FORBIDDEN", "您的 PAM 角色無此權限");
    return { jobs: app.batch.jobs(), runs: app.batch.runs({ limit: 100 }), scheduler: cfg.batch.scheduler, timeZone: cfg.batch.timeZone };
  });

  route("POST", "/api/batch/:job/run", async (ctx, [job]) => {
    const s = need(ctx, "BATCH_RUN");
    return { run: await app.batch.run(job, { trigger: "CONSOLE", by: s.empId, businessDate: ctx.body.businessDate, force: ctx.body.force === true }) };
  });

  route("GET", "/api/archive/verify", (ctx) => {
    const s = need(ctx, "AUDIT_READ");
    const v = app.archive.verify();
    app.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "ARCHIVE_VERIFY", result: v.ok ? "SUCCESS" : "ALERT", detail: v.ok ? `封存檔 ${v.files} 個雜湊相符` : v.problems.slice(0, 5).join("；"), ip: ctx.ip });
    return v;
  });

  // --- system-to-system API (R-14): OAuth 2.0 bearer JWT, optional mTLS binding ----
  const needClient = (ctx: Ctx, scope: ApiScope): ApiClient => {
    if (!app.apiAuth) throw new HttpError(404, "NOT_FOUND", "Not found");
    const hdr = app.config.api?.clientCertHeader;
    const cert = hdr ? String(ctx.req.headers[hdr] ?? "") || undefined : undefined;
    try {
      ctx.client = app.apiAuth.authenticate(ctx.req.headers.authorization, cert, scope);
    } catch (err) {
      if (err instanceof HttpError) app.audit.append({ actor: "API", role: "api-client", action: "API_AUTH", result: "REFUSED", detail: `${ctx.req.method} ${ctx.url.pathname}：${err.message}`, ip: ctx.ip });
      throw err;
    }
    if (!apiLimiter.allow(ctx.client.clientId)) throw new HttpError(429, "RATE_LIMIT", "請求過於頻繁，請稍後再試");
    return ctx.client;
  };
  const apiAudit = (ctx: Ctx, c: ApiClient, action: string, detail: string, target?: string) =>
    app.audit.append({ actor: `api:${c.clientId}`, role: "api-client", action, result: "INFO", target, detail: detail + (c.tokenId ? `；jti ${c.tokenId}` : ""), ip: ctx.ip });
  const DATE_TIME = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

  route("GET", "/api/v1/requests", (ctx) => {
    const c = needClient(ctx, API_SCOPES.REQUESTS_READ);
    const q = ctx.url.searchParams;
    const status = q.get("status") as RequestStatus | null;
    const from = q.get("from") ?? undefined;
    const to = q.get("to") ?? undefined;
    if ((from && !DATE_TIME.test(from)) || (to && !DATE_TIME.test(to))) throw new HttpError(400, "BAD_QUERY", "from／to 須為 ISO 8601 日期");
    const limit = Math.min(500, Math.max(1, Number(q.get("limit") ?? 100) || 100));
    const rows = app.ops.list({ status: status ?? undefined }).filter((r) => (!from || r.createdAt >= from) && (!to || r.createdAt <= to));
    apiAudit(ctx, c, "API_QUERY", `查詢申請 ${rows.length} 筆；status=${status ?? "*"} from=${from ?? "*"} to=${to ?? "*"}`);
    return { total: rows.length, requests: rows.slice(0, limit) };
  });

  route("GET", "/api/v1/requests/:id", (ctx, [id]) => {
    const c = needClient(ctx, API_SCOPES.REQUESTS_READ);
    let request: unknown;
    let archived = false;
    try {
      request = app.ops.get(id);
    } catch (err) {
      request = app.archive.findRequest(id);
      archived = true;
      if (!request) throw err;
    }
    apiAudit(ctx, c, "API_QUERY", archived ? "查詢已封存申請" : "查詢申請", id);
    return { request, archived };
  });

  route("GET", "/api/v1/reconciliation", async (ctx) => {
    const c = needClient(ctx, API_SCOPES.LEDGER_READ);
    const rec = await app.ops.reconcile();
    apiAudit(ctx, c, "API_QUERY", `查詢對帳：${rec.ok ? "一致" : "不一致"}`);
    return rec;
  });

  route("POST", "/api/v1/batch/:job/run", async (ctx, [job]) => {
    const c = needClient(ctx, API_SCOPES.BATCH_RUN);
    return { run: await app.batch.run(job, { trigger: "API" as Trigger, by: `api:${c.clientId}`, businessDate: ctx.body.businessDate, force: ctx.body.force === true }) };
  });

  // --- R-15: OpenAPI document and notification (webhook) management ---------
  const openapi = JSON.stringify(openApiDocument());
  route("GET", "/api/v1/openapi.json", () => JSON.parse(openapi));

  route("GET", "/api/v1/webhooks", (ctx) => {
    const c = needClient(ctx, API_SCOPES.WEBHOOKS_MANAGE);
    if (!app.webhooks) throw new HttpError(404, "NOT_FOUND", "未設定通知訂閱");
    const q = ctx.url.searchParams;
    const status = q.get("status") as DeliveryStatus | null;
    if (status && !["PENDING", "RETRYING", "DELIVERED", "DEAD"].includes(status)) throw new HttpError(400, "BAD_QUERY", "status 不正確");
    const limit = Math.min(500, Math.max(1, Number(q.get("limit") ?? 100) || 100));
    apiAudit(ctx, c, "API_QUERY", `查詢通知紀錄；status=${status ?? "*"}`);
    return { subscriptions: app.webhooks.subscriptions(), deliveries: app.webhooks.list({ status: status ?? undefined, limit }) };
  });

  route("POST", "/api/v1/webhooks/deliveries/:id/redeliver", async (ctx, [id]) => {
    const c = needClient(ctx, API_SCOPES.WEBHOOKS_MANAGE);
    if (!app.webhooks) throw new HttpError(404, "NOT_FOUND", "未設定通知訂閱");
    return { delivery: await app.webhooks.redeliver(id, `api:${c.clientId}`) };
  });

  // --- client application scenarios (programmable deposit tokens) --------------
  route("GET", "/api/scenarios", (ctx) => {
    need(ctx, "SCENARIO_VIEW");
    return { ledger: app.programmable.mode, ledgerId: app.programmable.ledgerId, risk: app.programmable.rulePack, scenarios: scenarioCatalog(), runs: app.scenarioRuns.slice(-50).reverse().map(({ steps: _s, ...r }) => r) };
  });

  route("GET", "/api/scenarios/runs/:id", (ctx, [id]) => {
    need(ctx, "SCENARIO_VIEW");
    const r = app.scenarioRuns.find((x) => x.runId === id);
    if (!r) throw new HttpError(404, "NOT_FOUND", "查無此執行紀錄");
    return { run: r, txs: app.programmable.view.txs().filter((t) => r.steps.some((st) => st.txs.includes(t.txId))) };
  });

  route("POST", "/api/scenarios/:id/run", async (ctx, [id]) => {
    const s = need(ctx, "SCENARIO_RUN");
    if (!cfg.demoMode) throw new HttpError(409, "SCENARIO_SIM_ONLY", "應用案例目前僅在示範模式（模擬帳本）執行");
    const variant = ctx.body.variant ? String(ctx.body.variant) : undefined;
    const run = await runScenario(app.programmable, id, { variant, by: s.empId });
    app.scenarioRuns.push(run);
    if (app.scenarioRuns.length > 200) app.scenarioRuns.splice(0, app.scenarioRuns.length - 200);
    return { run };
  });

  route("GET", "/api/programmable", (ctx) => {
    need(ctx, "SCENARIO_VIEW");
    return app.programmable.snapshot();
  });

  route("POST", "/api/system/limits", (ctx) => {
    const s = need(ctx, "SYSTEM_CONFIG");
    return { limits: app.ops.updateLimits(actor(s, ctx.ip), ctx.body.limits, String(ctx.body.reason ?? "")) };
  });

  route("GET", "/api/system", async (ctx) => {
    const s = need(ctx, "SYSTEM_VIEW");
    app.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "SYSTEM_VIEW", result: "INFO", detail: "檢視系統設定（JIT）", ip: ctx.ip });
    const statuses = await Promise.all(app.router.chains().map((c) => app.router.route(c).adapter.status()));
    return {
      chains: statuses,
      pam: { provider: app.pam.name, groupPrefix: cfg.pam.groupPrefix },
      signer: { kind: app.signer.kind, address: app.signer.address() },
      session: { idleTimeoutMin: app.auth.cfg.idleTimeoutMs / 60000, maxJitMin: app.auth.cfg.maxJitMinutes },
      audit: { entries: app.audit.size(), head: app.audit.head() },
      limits: app.ops.limits,
      wallets: app.wallets.all(),
      reconciliation: app.ops.lastReconciliation,
    };
  });

  return async (req: IncomingMessage, res: ServerResponse) => {
    securityHeaders(res, cfg.cookieSecure);
    const url = new URL(req.url ?? "/", "http://localhost");
    // Behind Cloud Run / a load balancer the client IP is appended on the right;
    // anything further left is client-controlled, so count hops from the right.
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const fwd = cfg.trustProxyHops > 0 && xff.length >= cfg.trustProxyHops ? xff[xff.length - cfg.trustProxyHops] : "";
    const ip = fwd || req.socket.remoteAddress || "";
    res.once("finish", () => app.metrics.inc("twdtd_http_requests_total", { class: `${Math.floor(res.statusCode / 100)}xx` }));
    try {
      if (!url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "METHOD", "Method not allowed");
        const f = files.get(url.pathname === "/" ? "/index.html" : url.pathname);
        if (!f) throw new HttpError(404, "NOT_FOUND", "Not found");
        res.statusCode = 200;
        res.setHeader("Content-Type", f.type);
        res.setHeader("Cache-Control", f.type.startsWith("text/html") ? "no-store" : "public, max-age=300");
        res.end(req.method === "HEAD" ? undefined : f.body);
        return;
      }
      const ctx: Ctx = { req, res, url, ip };
      const isApiV1 = url.pathname.startsWith("/api/v1/");
      // /api/v1 never uses the staff session cookie: bearer token only, so no CSRF surface.
      if (!isApiV1) ctx.session = app.auth.touch(parseCookies(req.headers.cookie)[cookieName]);
      if (req.method === "POST" && isApiV1) {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "BAD_JSON", "Content-Type 須為 application/json");
        ctx.body = await readBody(req);
      } else if (req.method === "POST") {
        // CSRF: same-origin JSON only (SameSite=Strict cookie + custom header + Origin check).
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json") || req.headers["x-requested-with"] !== "fetch") {
          throw new HttpError(403, "CSRF", "Request rejected");
        }
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, "CSRF", "Cross-origin request rejected");
        if (url.pathname.startsWith("/api/auth/") && !loginLimiter.allow(ip)) throw new HttpError(429, "RATE_LIMIT", "嘗試次數過多，請稍後再試");
        if (!writeLimiter.allow(ip)) throw new HttpError(429, "RATE_LIMIT", "請求過於頻繁，請稍後再試");
        ctx.body = await readBody(req);
      }
      for (const [method, segments, handler] of routes) {
        const params = method === req.method ? matchRoute(segments, url.pathname) : undefined;
        if (params) {
          const out = await handler(ctx, params);
          if (out !== undefined) json(res, 200, out);
          return;
        }
      }
      throw new HttpError(404, "NOT_FOUND", "Not found");
    } catch (err) {
      if (err instanceof HttpError) {
        const reason = REJECT_REASON[err.code];
        if (reason) app.metrics.inc("twdtd_http_rejected_total", { reason });
        json(res, err.status, { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
      } else {
        console.error(new Date().toISOString(), req.method, url.pathname, err);
        json(res, 500, { error: "INTERNAL", message: "系統錯誤，請聯絡管理員" });
      }
    }
  };
}

/**
 * Prometheus endpoint on its own port (METRICS_PORT): the Service exposes it to
 * the monitoring namespace only, never through the Ingress. Bearer token required.
 */
export function buildMetricsHandler(app: App) {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  const token = app.config.metricsToken;
  return async (req: IncomingMessage, res: ServerResponse) => {
    const auth = String(req.headers.authorization ?? "");
    const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const ok = !!token && presented.length > 0 && timingSafeEqual(digest(presented), digest(token));
    if (req.method !== "GET" || new URL(req.url ?? "/", "http://localhost").pathname !== "/metrics" || !ok) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    try {
      const body = await app.metrics.render(app);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(body);
    } catch (err) {
      console.error(new Date().toISOString(), "metrics", err);
      res.statusCode = 500;
      res.end("error");
    }
  };
}

async function main() {
  const config = loadConfig();
  const app = await createApp(config);
  if (config.auditStdout) {
    // One JSON object per line: shipped by Grafana Alloy / Promtail to Loki and by the
    // Wazuh agent (or the bank SIEM) as an off-host copy of the hash-chained trail.
    const ship = (e: object) => process.stdout.write(JSON.stringify({ type: "twdtd.audit", ...e }) + "\n");
    app.audit.list().forEach(ship); // entries written during start-up (SYSTEM_START, demo seed)
    app.audit.onAppend(ship);
  }
  const server = createServer(buildHandler(app));
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  const timer = setInterval(() => app.ops.watch().catch((e) => console.error("watcher", e)), 3000);
  timer.unref();
  if (config.batch.scheduler === "internal") {
    const batchTimer = setInterval(() => app.batch.tick().catch((e) => console.error("batch", e)), 60_000);
    batchTimer.unref();
  }
  if (app.webhooks) {
    const hooks = app.webhooks;
    const webhookTimer = setInterval(() => hooks.tick().catch((e) => console.error("webhooks", e)), 5_000);
    webhookTimer.unref();
  }
  if (config.metricsToken) {
    const metricsServer = createServer(buildMetricsHandler(app));
    metricsServer.listen(config.metricsPort, config.host, () => console.log(`metrics on :${config.metricsPort}/metrics`));
  }
  server.listen(config.port, config.host, () => {
    console.log(`Demo Bank TWD-TD console on http://${config.host}:${config.port} (DEMO_MODE=${config.demoMode})`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
