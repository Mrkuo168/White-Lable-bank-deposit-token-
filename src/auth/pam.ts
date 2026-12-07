import { readFileSync } from "node:fs";

/** What the bank's PAM returns for one employee. The system stores no permissions of its own. */
export interface PamIdentity {
  empId: string;
  name: string;
  unit: string;
  title: string;
  status: "ACTIVE" | "DISABLED";
  statusLabel: string;
  groups: string[];
  /** Masked label of the registered OTP device, shown on the second-factor screen. */
  otpDevice?: string;
}

/**
 * Pluggable PAM interface. Swap the mock for the vendor's API by implementing
 * `lookup` (see HttpPamProvider and docs/PAM-INTEGRATION.md).
 */
export interface PamProvider {
  readonly name: string;
  /** Returns undefined when PAM has no record of the employee. */
  lookup(empId: string): Promise<PamIdentity | undefined>;
}

/** Reads a JSON fixture of fictional staff (data/pam-directory.json). */
export class MockPamProvider implements PamProvider {
  readonly name = "mock";
  private readonly byId: Map<string, PamIdentity>;

  constructor(employees: PamIdentity[]) {
    this.byId = new Map(employees.map((e) => [e.empId, e]));
  }

  static fromFile(path: string): MockPamProvider {
    const json = JSON.parse(readFileSync(path, "utf8"));
    return new MockPamProvider(json.employees);
  }

  async lookup(empId: string): Promise<PamIdentity | undefined> {
    const e = this.byId.get(empId);
    return e ? { ...e, groups: [...e.groups] } : undefined;
  }

  all(): PamIdentity[] {
    return [...this.byId.values()];
  }
}

export interface HttpPamConfig {
  /** e.g. https://pam.internal.example/api/v1 */
  baseUrl: string;
  /** Path template; {empId} is URL-encoded in. */
  identityPath?: string;
  /** Service credential, sent as a bearer token. Keep it in Secret Manager. */
  token: string;
  timeoutMs?: number;
  /** Maps the vendor's JSON onto PamIdentity. */
  map?: (body: any) => PamIdentity;
  fetchImpl?: typeof fetch;
}

/**
 * Generic REST adapter for a vendor PAM. The field mapping is an assumption
 * until the vendor's API spec is available; override `map` to fit it.
 */
export class HttpPamProvider implements PamProvider {
  readonly name = "http";

  constructor(private readonly cfg: HttpPamConfig) {
    if (!/^https:\/\//.test(cfg.baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(cfg.baseUrl)) {
      throw new Error("PAM_BASE_URL must use https");
    }
  }

  async lookup(empId: string): Promise<PamIdentity | undefined> {
    if (!/^\d{7}$/.test(empId)) return undefined;
    const path = (this.cfg.identityPath ?? "/identities/{empId}").replace("{empId}", encodeURIComponent(empId));
    const res = await (this.cfg.fetchImpl ?? fetch)(this.cfg.baseUrl.replace(/\/$/, "") + path, {
      headers: { Authorization: `Bearer ${this.cfg.token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 5000),
    });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`PAM lookup failed: HTTP ${res.status}`);
    const body = await res.json();
    return (this.cfg.map ?? defaultMap)(body);
  }
}

function defaultMap(b: any): PamIdentity {
  const active = String(b.status ?? b.accountStatus ?? "").toUpperCase() === "ACTIVE";
  return {
    empId: String(b.employeeId ?? b.empId),
    name: String(b.displayName ?? b.name ?? ""),
    unit: String(b.department ?? b.unit ?? ""),
    title: String(b.title ?? ""),
    status: active ? "ACTIVE" : "DISABLED",
    statusLabel: active ? "在職" : String(b.statusReason ?? "停用"),
    groups: Array.isArray(b.groups) ? b.groups.map(String) : [],
  };
}
