import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Second factor. Production plugs in the bank's OTP / certificate service.
 * The mock derives a per-employee RFC 6238 TOTP secret from a server seed.
 */
export interface OtpVerifier {
  readonly name: string;
  verify(empId: string, code: string, now?: number): boolean;
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(buf).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return bin.toString().padStart(digits, "0");
}

export class TotpVerifier implements OtpVerifier {
  readonly name = "totp-mock";

  constructor(private readonly seed: string, private readonly stepSeconds = 30) {
    if (seed.length < 16) throw new Error("OTP seed must be at least 16 characters");
  }

  private secret(empId: string): Buffer {
    return createHmac("sha256", this.seed).update("otp:" + empId).digest();
  }

  /** Current code; exposed only by the demo helper endpoint when DEMO_MODE=true. */
  current(empId: string, now = Date.now()): string {
    return hotp(this.secret(empId), Math.floor(now / 1000 / this.stepSeconds));
  }

  verify(empId: string, code: string, now = Date.now()): boolean {
    if (!/^\d{6}$/.test(code)) return false;
    const step = Math.floor(now / 1000 / this.stepSeconds);
    for (const drift of [-1, 0, 1]) {
      const expected = hotp(this.secret(empId), step + drift);
      if (timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return true;
    }
    return false;
  }
}
