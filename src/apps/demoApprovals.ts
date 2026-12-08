import { generateKeyPairSync, KeyObject, sign } from "node:crypto";
import type { LedgerIntent } from "../ports/intent.js";
import type { ApprovalEvidence, ApprovalProvider } from "../ports/custody.js";

/**
 * L4 應用與通路 — approver devices for the demo (FIDO2 stand-in).
 *
 * In production each approver signs `intentHash` with a WebAuthn credential
 * on their own device (R5). Here every demo approver gets an Ed25519 device
 * key; `collect` returns assertions from the maker, the checker, the
 * compliance officer and the client's internet-banking authorisation, and
 * the key pillar (gate 1) decides which of them the key policy needs.
 * The demo runner is NOT a separation of duties: it is labelled as such in
 * every assertion (approverId) and in the audit trail.
 */
export class DemoApprovals implements ApprovalProvider {
  private readonly devices = new Map<string, { id: string; role: ApprovalEvidence["role"]; key: KeyObject }>();

  constructor(
    private readonly register: (d: { deviceKeyId: string; approverId: string; role: ApprovalEvidence["role"]; publicKey: string }) => void,
    private readonly clock: () => Date = () => new Date(),
    private readonly defaults = { maker: "demo-maker", checker: "demo-checker", compliance: "demo-compliance", client: "demo-client-ebank", duty: "demo-duty-officer" },
  ) {}

  private device(approverId: string, role: ApprovalEvidence["role"]) {
    const id = `dev:${role}:${approverId}`;
    let d = this.devices.get(id);
    if (!d) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      d = { id, role, key: privateKey };
      this.devices.set(id, d);
      this.register({ deviceKeyId: id, approverId, role, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    }
    return d;
  }

  assertion(approverId: string, role: ApprovalEvidence["role"], hash: string): ApprovalEvidence {
    const d = this.device(approverId, role);
    return { approverId, role, deviceKeyId: d.id, intentHash: hash, signature: sign(null, Buffer.from(hash, "hex"), d.key).toString("base64"), signedAt: this.clock().toISOString() };
  }

  async collect(_intent: LedgerIntent, hash: string, ctx: { maker?: string; checker?: string; keyRefs: string[] }): Promise<ApprovalEvidence[]> {
    return [
      this.assertion(ctx.maker ?? this.defaults.maker, "MAKER", hash),
      this.assertion(ctx.checker ?? this.defaults.checker, "CHECKER", hash),
      this.assertion(this.defaults.compliance, "COMPLIANCE", hash),
      this.assertion(this.defaults.client, "CLIENT", hash),
      this.assertion(this.defaults.duty, "DUTY_OFFICER", hash),
    ];
  }
}
