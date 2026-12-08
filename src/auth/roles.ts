import { PamIdentity } from "./pam.js";

export type Role = "maker" | "checker" | "audit" | "admin";

export type Entitlement =
  | "REQUEST_MINT"
  | "REQUEST_ALLOCATE"
  | "REQUEST_TRANSFER"
  | "REQUEST_REDEEM"
  | "APPROVE"
  | "CUSTODY_VIEW"
  | "AUDIT_READ"
  | "AUDIT_EXPORT"
  | "SYSTEM_VIEW"
  | "SECURITY_VIEW"
  | "KILL_SWITCH"
  | "SYSTEM_CONFIG"
  | "BATCH_RUN"
  | "SCENARIO_VIEW"
  | "SCENARIO_RUN";

export const ROLE_LABEL: Record<Role, string> = {
  maker: "資金調度部 經辦（Maker）",
  checker: "資金調度部 覆核主管（Checker）",
  audit: "內稽內控 稽核員（唯讀）",
  admin: "系統管理員（JIT 特權）",
};

export const ROLE_ENTITLEMENTS: Record<Role, Entitlement[]> = {
  maker: ["REQUEST_MINT", "REQUEST_ALLOCATE", "REQUEST_TRANSFER", "REQUEST_REDEEM", "CUSTODY_VIEW", "SCENARIO_VIEW", "SCENARIO_RUN"],
  checker: ["APPROVE", "CUSTODY_VIEW", "SCENARIO_VIEW", "SCENARIO_RUN"],
  audit: ["CUSTODY_VIEW", "AUDIT_READ", "AUDIT_EXPORT", "SECURITY_VIEW", "SCENARIO_VIEW"],
  // Privileged but cannot mint, move or approve anything. The kill switch can
  // only stop activity; resuming requires the invariant to hold.
  admin: ["SYSTEM_VIEW", "SECURITY_VIEW", "KILL_SWITCH", "SYSTEM_CONFIG", "BATCH_RUN"],
};

/** PAM group suffix -> system role. The prefix is configurable (PAM_GROUP_PREFIX). */
// A Map (not an object literal) so a PAM group such as "<prefix>-__proto__"
// can never resolve to a prototype property.
const GROUP_SUFFIX = new Map<string, Role>([
  ["TREASURY-MAKER", "maker"],
  ["TREASURY-CHECKER", "checker"],
  ["AUDIT-READONLY", "audit"],
  ["SYSADMIN-PRIV", "admin"],
]);

export function groupName(prefix: string, role: Role): string {
  const suffix = [...GROUP_SUFFIX].find(([, r]) => r === role)![0];
  return `${prefix}-${suffix}`;
}

export type AccessDecision =
  | { ok: true; role: Role; entitlements: Entitlement[]; matchedGroup: string; jitRequired: boolean }
  | { ok: false; code: "PAM_NOT_FOUND" | "PAM_DISABLED" | "NO_GROUP" | "SOD_CONFLICT"; message: string; roles?: Role[] };

/**
 * Maps a PAM identity to exactly one system role, or refuses the login:
 * no PAM record, disabled account, no TWD-TD group, or a segregation-of-duties
 * conflict (more than one TWD-TD role, e.g. both MAKER and CHECKER).
 */
export function resolveAccess(identity: PamIdentity | undefined, prefix: string): AccessDecision {
  if (!identity) return { ok: false, code: "PAM_NOT_FOUND", message: "PAM 查無此員工代號" };
  if (identity.status !== "ACTIVE") {
    return { ok: false, code: "PAM_DISABLED", message: `PAM 帳號狀態為「${identity.statusLabel}」，不得登入` };
  }
  const matches: Array<[string, Role]> = [];
  for (const g of identity.groups) {
    if (!g.startsWith(prefix + "-")) continue;
    const role = GROUP_SUFFIX.get(g.slice(prefix.length + 1));
    if (role) matches.push([g, role]);
  }
  if (matches.length === 0) {
    return { ok: false, code: "NO_GROUP", message: "PAM 未授予本系統任何 TWD-TD 群組" };
  }
  const roles = [...new Set(matches.map(([, r]) => r))];
  if (roles.length > 1) {
    const names = roles.map((r) => ROLE_LABEL[r]).join("、");
    return { ok: false, code: "SOD_CONFLICT", message: `職能分離衝突：同時具有 ${names}`, roles };
  }
  const [group, role] = matches[0];
  return { ok: true, role, entitlements: ROLE_ENTITLEMENTS[role], matchedGroup: group, jitRequired: role === "admin" };
}
