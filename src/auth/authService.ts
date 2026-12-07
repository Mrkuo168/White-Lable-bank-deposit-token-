import { randomBytes } from "node:crypto";
import { AuditLog } from "../audit/auditLog.js";
import { IdentityProvider, LoginMethod } from "./directory.js";
import { OtpVerifier } from "./otp.js";
import { PamIdentity, PamProvider } from "./pam.js";
import { AccessDecision, Entitlement, resolveAccess, Role, ROLE_LABEL } from "./roles.js";
import { HttpError } from "../util.js";

export interface Session {
  id: string;
  empId: string;
  name: string;
  unit: string;
  title: string;
  role: Role;
  roleLabel: string;
  entitlements: Entitlement[];
  groups: string[];
  createdAt: number;
  lastSeen: number;
  /** Hard expiry for JIT privileged sessions. */
  expiresAt?: number;
  jitReason?: string;
}

interface LoginTicket {
  id: string;
  empId: string;
  method: LoginMethod;
  createdAt: number;
  otpAttempts: number;
  stage: "otp" | "jit";
  pam?: PamIdentity;
  decision?: AccessDecision;
}

export interface AuthConfig {
  pamGroupPrefix: string;
  idleTimeoutMs: number; // 15 min per the deck
  maxJitMinutes: number; // 120
  maxFailures: number;
  lockoutMs: number;
  ticketTtlMs: number;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  pamGroupPrefix: "DEMOBANK-TWDTD",
  idleTimeoutMs: 15 * 60_000,
  maxJitMinutes: 120,
  maxFailures: 5,
  lockoutMs: 15 * 60_000,
  ticketTtlMs: 5 * 60_000,
};

export interface OtpResult {
  pam?: PamIdentity;
  decision: AccessDecision;
  session?: Session;
  ticket?: string; // returned when JIT is still required
}

/**
 * Four-step staff login from the deck: first factor (AD / IC card), second
 * factor (OTP), PAM lookup, role mapping + session. Every step, including
 * refusals, is written to the audit trail.
 */
export class AuthService {
  private readonly tickets = new Map<string, LoginTicket>();
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, { count: number; lockedUntil?: number }>();

  constructor(
    private readonly directory: IdentityProvider,
    private readonly otp: OtpVerifier,
    private readonly pam: PamProvider,
    private readonly audit: AuditLog,
    readonly cfg: AuthConfig = DEFAULT_AUTH_CONFIG,
    private readonly now: () => number = () => Date.now()
  ) {}

  private newId(): string {
    return randomBytes(32).toString("base64url");
  }

  private checkLock(empId: string) {
    const f = this.failures.get(empId);
    if (f?.lockedUntil && f.lockedUntil > this.now()) {
      throw new HttpError(429, "LOCKED", "登入失敗次數過多，帳號暫時鎖定 15 分鐘");
    }
  }

  private fail(empId: string) {
    const f = this.failures.get(empId) ?? { count: 0 };
    f.count += 1;
    if (f.count >= this.cfg.maxFailures) {
      f.lockedUntil = this.now() + this.cfg.lockoutMs;
      f.count = 0;
    }
    this.failures.set(empId, f);
  }

  async login(method: LoginMethod, empId: string, secret: string, ip?: string): Promise<{ ticket: string }> {
    if (method !== "ad" && method !== "card") throw new HttpError(400, "BAD_METHOD", "不支援的登入方式");
    if (!/^\d{7}$/.test(empId)) throw new HttpError(400, "BAD_EMP_ID", "員工代號須為 7 位數字");
    this.checkLock(empId);
    const ok = await this.directory.authenticate(method, empId, secret);
    const factor = method === "ad" ? "AD 網域密碼" : "行員憑證 IC 卡";
    if (!ok) {
      this.fail(empId);
      this.audit.append({ actor: empId, action: "LOGIN_FIRST_FACTOR", result: "REFUSED", detail: `${factor}驗證失敗`, ip });
      throw new HttpError(401, "FIRST_FACTOR_FAILED", "員工代號或密碼／PIN 錯誤");
    }
    this.audit.append({ actor: empId, action: "LOGIN_FIRST_FACTOR", result: "SUCCESS", detail: factor, ip });
    const ticket: LoginTicket = { id: this.newId(), empId, method, createdAt: this.now(), otpAttempts: 0, stage: "otp" };
    this.tickets.set(ticket.id, ticket);
    return { ticket: ticket.id };
  }

  private ticket(id: string, stage: LoginTicket["stage"]): LoginTicket {
    const t = this.tickets.get(id);
    if (!t || t.stage !== stage || this.now() - t.createdAt > this.cfg.ticketTtlMs) {
      if (t) this.tickets.delete(id);
      throw new HttpError(401, "TICKET_EXPIRED", "登入流程逾時，請重新登入");
    }
    return t;
  }

  /** Employee id behind a pending OTP ticket (used by the demo OTP helper). */
  ticketEmp(id: string): string {
    return this.ticket(id, "otp").empId;
  }

  async verifyOtp(ticketId: string, code: string, ip?: string): Promise<OtpResult> {
    const t = this.ticket(ticketId, "otp");
    this.checkLock(t.empId);
    if (!this.otp.verify(t.empId, String(code ?? ""))) {
      t.otpAttempts += 1;
      this.fail(t.empId);
      this.audit.append({ actor: t.empId, action: "LOGIN_OTP", result: "REFUSED", detail: "OTP 錯誤", ip });
      if (t.otpAttempts >= 3) this.tickets.delete(ticketId);
      throw new HttpError(401, "OTP_FAILED", t.otpAttempts >= 3 ? "OTP 錯誤次數過多，請重新登入" : "OTP 錯誤，請重新輸入");
    }
    this.failures.delete(t.empId);
    this.audit.append({ actor: t.empId, action: "LOGIN_OTP", result: "SUCCESS", ip });

    const pam = await this.pam.lookup(t.empId);
    const decision = resolveAccess(pam, this.cfg.pamGroupPrefix);
    const who = { actor: t.empId, actorName: pam?.name, ip };
    if (!decision.ok) {
      this.tickets.delete(ticketId);
      this.audit.append({ ...who, action: "LOGIN_PAM", result: "REFUSED", detail: `${decision.code}：${decision.message}` });
      return { pam, decision };
    }
    this.audit.append({ ...who, role: decision.role, action: "LOGIN_PAM", result: "SUCCESS", detail: `群組 ${decision.matchedGroup} → ${ROLE_LABEL[decision.role]}` });
    if (decision.jitRequired) {
      t.stage = "jit";
      t.pam = pam;
      t.decision = decision;
      t.createdAt = this.now();
      return { pam, decision, ticket: ticketId };
    }
    this.tickets.delete(ticketId);
    return { pam, decision, session: this.createSession(pam!, decision, ip) };
  }

  /** Privileged role: a time-boxed (≤ 2 h) just-in-time session with a recorded reason. */
  requestJit(ticketId: string, reason: string, minutes: number, ip?: string): Session {
    const t = this.ticket(ticketId, "jit");
    const r = String(reason ?? "").trim();
    if (r.length < 4 || r.length > 200) throw new HttpError(400, "JIT_REASON", "請填寫 4–200 字的特權使用事由");
    const m = Math.floor(Number(minutes));
    if (!(m >= 5 && m <= this.cfg.maxJitMinutes)) throw new HttpError(400, "JIT_DURATION", `JIT 時效須介於 5 與 ${this.cfg.maxJitMinutes} 分鐘`);
    this.tickets.delete(ticketId);
    if (!t.pam || !t.decision?.ok) throw new HttpError(401, "TICKET_EXPIRED", "登入流程逾時，請重新登入");
    const session = this.createSession(t.pam, t.decision, ip, { minutes: m, reason: r });
    return session;
  }

  private createSession(pam: PamIdentity, d: Extract<AccessDecision, { ok: true }>, ip?: string, jit?: { minutes: number; reason: string }): Session {
    const now = this.now();
    const s: Session = {
      id: this.newId(),
      empId: pam.empId,
      name: pam.name,
      unit: pam.unit,
      title: pam.title,
      role: d.role,
      roleLabel: ROLE_LABEL[d.role],
      entitlements: d.entitlements,
      groups: pam.groups,
      createdAt: now,
      lastSeen: now,
      expiresAt: jit ? now + jit.minutes * 60_000 : undefined,
      jitReason: jit?.reason,
    };
    this.sessions.set(s.id, s);
    this.audit.append({
      actor: s.empId, actorName: s.name, role: s.role, action: "SESSION_START", result: "SUCCESS", ip,
      detail: jit ? `JIT ${jit.minutes} 分鐘；事由：${jit.reason}` : `閒置 ${this.cfg.idleTimeoutMs / 60000} 分鐘自動登出`,
    });
    return s;
  }

  /** Returns the live session and refreshes its idle timer, or undefined. */
  touch(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(id);
    if (!s) return undefined;
    const now = this.now();
    const idle = now - s.lastSeen > this.cfg.idleTimeoutMs;
    const expired = s.expiresAt !== undefined && now > s.expiresAt;
    if (idle || expired) {
      this.sessions.delete(id);
      this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "SESSION_END", result: "INFO", detail: idle ? "閒置逾時登出" : "JIT 時效屆滿" });
      return undefined;
    }
    s.lastSeen = now;
    return s;
  }

  logout(id: string | undefined, ip?: string) {
    const s = id ? this.sessions.get(id) : undefined;
    if (!s) return;
    this.sessions.delete(s.id);
    this.audit.append({ actor: s.empId, actorName: s.name, role: s.role, action: "SESSION_END", result: "INFO", detail: "使用者登出", ip });
  }

  /** Live (not idle, not expired) sessions by role, for the security dashboard and metrics. */
  sessionStats(): { byRole: Record<string, number>; jit: Array<{ empId: string; name: string; reason?: string; expiresAt?: number }> } {
    const now = this.now();
    const byRole: Record<string, number> = {};
    const jit: Array<{ empId: string; name: string; reason?: string; expiresAt?: number }> = [];
    for (const s of this.sessions.values()) {
      if (now - s.lastSeen > this.cfg.idleTimeoutMs || (s.expiresAt !== undefined && now > s.expiresAt)) continue;
      byRole[s.role] = (byRole[s.role] ?? 0) + 1;
      if (s.expiresAt !== undefined) jit.push({ empId: s.empId, name: s.name, reason: s.jitReason, expiresAt: s.expiresAt });
    }
    return { byRole, jit };
  }

  /** Step-up check for approvals (second factor at the moment of approval). */
  verifyStepUp(session: Session, code: string): boolean {
    return this.otp.verify(session.empId, String(code ?? ""));
  }
}
