import { createHash, generateKeyPairSync, KeyObject, randomBytes, sign, verify } from "node:crypto";
import { SigningKey } from "ethers";
import type { FetchLike } from "../../../src/pillars/custody/remote/types.js";

/**
 * In-process fake of the Dfns API surface DfnsSigner uses. It enforces the
 * user-action flow: the challenge is bound to method + path + body, the
 * clientData must be signed by the registered credential, and the token is
 * single use.
 */
export class FakeDfns {
  readonly credential = generateKeyPairSync("ed25519");
  readonly credentialId = "cr-test";
  readonly token = "svc-token";
  calls: string[] = [];
  /** Signatures stay Pending for this many polls (Dfns policy approval). */
  pendingPolls = 0;
  /** Next signature request is rejected by "policy". */
  rejectNext = false;
  /** Malicious HSM: signs a different digest. */
  tamper = false;
  private keys = new Map<string, { curve: string; ed?: KeyObject; edPub?: string; secp?: SigningKey }>();
  private challenges = new Map<string, { challenge: string; bind: string }>();
  private actions = new Map<string, string>();
  private sigs = new Map<string, { polls: number; status: string; signature?: object }>();

  fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname;
    this.calls.push(`${init.method} ${path}`);
    const json = (status: number, o: unknown) => ({ status, ok: status < 300, text: async () => JSON.stringify(o) });
    if (init.headers.authorization !== `Bearer ${this.token}`) return json(401, { error: "auth" });
    const body = init.body ? JSON.parse(init.body) : undefined;

    if (path === "/auth/action/init") {
      const challenge = randomBytes(16).toString("base64url");
      const id = `ci-${randomBytes(6).toString("hex")}`;
      const bind = `${body.userActionHttpMethod} ${body.userActionHttpPath} ${createHash("sha256").update(body.userActionPayload).digest("hex")}`;
      this.challenges.set(id, { challenge, bind });
      return json(200, { challenge, challengeIdentifier: id, allowCredentials: { key: [{ id: this.credentialId, type: "public-key" }] } });
    }
    if (path === "/auth/action") {
      const c = this.challenges.get(body.challengeIdentifier);
      this.challenges.delete(body.challengeIdentifier);
      const a = body.firstFactor?.credentialAssertion;
      if (!c || body.firstFactor.kind !== "Key" || a.credId !== this.credentialId) return json(401, { error: "challenge" });
      const cd = Buffer.from(a.clientData, "base64url");
      const parsed = JSON.parse(cd.toString());
      if (parsed.type !== "key.get" || parsed.challenge !== c.challenge) return json(401, { error: "clientData" });
      if (!verify(null, cd, this.credential.publicKey, Buffer.from(a.signature, "base64url"))) return json(401, { error: "signature" });
      const ua = `ua-${randomBytes(8).toString("hex")}`;
      this.actions.set(ua, c.bind);
      return json(200, { userAction: ua });
    }
    if (init.method !== "GET") {
      const ua = init.headers["x-dfns-useraction"];
      const bound = ua ? this.actions.get(ua) : undefined;
      this.actions.delete(ua ?? "");
      if (bound !== `${init.method} ${path} ${createHash("sha256").update(init.body ?? "").digest("hex")}`) return json(403, { error: "user action missing, reused or for another request" });
    }

    if (init.method === "POST" && path === "/keys") {
      const id = `key-${randomBytes(6).toString("hex")}`;
      if (body.curve === "ed25519") {
        const kp = generateKeyPairSync("ed25519");
        const raw = kp.publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
        this.keys.set(id, { curve: "ed25519", ed: kp.privateKey, edPub: raw });
        return json(200, { id, scheme: "EdDSA", curve: "ed25519", publicKey: raw, status: "Active", store: body.store });
      }
      const sk = new SigningKey("0x" + randomBytes(32).toString("hex"));
      this.keys.set(id, { curve: "secp256k1", secp: sk });
      return json(200, { id, scheme: "ECDSA", curve: "secp256k1", publicKey: sk.compressedPublicKey.slice(2), status: "Active", store: body.store });
    }
    const m = path.split("/");
    const k = this.keys.get(decodeURIComponent(m[2] ?? ""));
    if (m[1] === "keys" && k && m.length === 3) {
      return json(200, { id: m[2], scheme: k.curve === "ed25519" ? "EdDSA" : "ECDSA", curve: k.curve, publicKey: k.edPub ?? k.secp!.compressedPublicKey.slice(2), status: "Active" });
    }
    if (m[1] === "keys" && k && m[3] === "signatures" && init.method === "POST") {
      const id = `sig-${randomBytes(6).toString("hex")}`;
      if (this.rejectNext) {
        this.rejectNext = false;
        this.sigs.set(id, { polls: 0, status: "Rejected" });
        return json(200, { id, keyId: m[2], status: "Rejected", reason: "policy: amount over approval limit" });
      }
      let data = Buffer.from(String(body.hash ?? body.message).slice(2), "hex");
      if (this.tamper) data = createHash("sha256").update(data).digest();
      let signature: object;
      if (k.ed) {
        if (body.kind !== "Message") return json(400, { error: "EdDSA needs kind Message" });
        const s = sign(null, data, k.ed);
        signature = { r: "0x" + s.subarray(0, 32).toString("hex"), s: "0x" + s.subarray(32).toString("hex"), encoded: "0x" + s.toString("hex") };
      } else {
        if (body.kind !== "Hash" || data.length !== 32) return json(400, { error: "ECDSA needs kind Hash" });
        const s = k.secp!.sign(data);
        signature = { r: s.r, s: s.s, recid: s.v - 27, encoded: s.serialized };
      }
      const status = this.pendingPolls > 0 ? "Pending" : "Signed";
      this.sigs.set(id, { polls: this.pendingPolls, status: "Signed", signature });
      return json(200, { id, keyId: m[2], status, ...(status === "Signed" ? { signature } : {}) });
    }
    if (m[1] === "keys" && m[3] === "signatures" && m[4] && init.method === "GET") {
      const s = this.sigs.get(m[4])!;
      if (s.polls-- > 0) return json(200, { id: m[4], keyId: m[2], status: "Pending" });
      return json(200, { id: m[4], keyId: m[2], status: s.status, signature: s.signature });
    }
    return json(404, { error: `no route ${init.method} ${path}` });
  };

  credentialPem(): string {
    return this.credential.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  }
}
