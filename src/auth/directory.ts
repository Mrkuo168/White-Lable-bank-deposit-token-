/**
 * First factor: AD domain password or staff IC card + PIN. Production binds to
 * the bank's AD (LDAPS / Kerberos) or the card's certificate. The demo never
 * receives or stores real credentials.
 */
export type LoginMethod = "ad" | "card";

export interface IdentityProvider {
  readonly name: string;
  authenticate(method: LoginMethod, empId: string, secret: string): Promise<boolean>;
}

/**
 * Demo directory: any employee ID with a 7-digit format and a non-empty
 * secret passes the first factor; PAM then decides access. Lockout is
 * enforced by the AuthService, not here.
 */
export class DemoDirectory implements IdentityProvider {
  readonly name = "demo-directory";

  async authenticate(_method: LoginMethod, empId: string, secret: string): Promise<boolean> {
    return /^\d{7}$/.test(empId) && secret.length > 0 && secret.length <= 256;
  }
}
