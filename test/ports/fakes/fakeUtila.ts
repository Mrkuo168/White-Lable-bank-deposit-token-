import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { computeAddress, hashMessage, SigningKey, Transaction } from "ethers";
import type { FetchLike } from "../../../src/pillars/custody/remote/types.js";

/** In-process fake of the Utila v2 API surface UtilaSigner uses (JWT RS256 checked). */
export class FakeUtila {
  readonly sa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly email = "svc@demo-bank.example";
  readonly vault = "v1";
  calls: string[] = [];
  /** Approval quorum: transactions sit in AWAITING_APPROVAL for this many polls. */
  approvalPolls = 0;
  declineNext = false;
  /** Utila ignores overrideParams and picks its own nonce. */
  ownNonce = false;
  lastEvmRequest?: Record<string, unknown>;
  private wallets = new Map<string, { sk: SigningKey; address: string }>();
  private txs = new Map<string, { polls: number; tx: Record<string, unknown> }>();

  private jwtOk(h?: string): boolean {
    if (!h?.startsWith("Bearer ")) return false;
    const [head, claims, sig] = h.slice(7).split(".");
    const c = JSON.parse(Buffer.from(claims, "base64url").toString());
    const ok = verify("sha256", Buffer.from(`${head}.${claims}`), this.sa.publicKey, Buffer.from(sig, "base64url"));
    return ok && JSON.parse(Buffer.from(head, "base64url").toString()).alg === "RS256" && c.sub === this.email && c.aud === "https://api.utila.io/" && c.exp > Date.now() / 1000;
  }

  fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    this.calls.push(`${init.method} ${path}`);
    const json = (status: number, o: unknown) => ({ status, ok: status < 300, text: async () => JSON.stringify(o) });
    if (!this.jwtOk(init.headers.authorization)) return json(401, { error: "jwt" });
    const body = init.body ? JSON.parse(init.body) : undefined;
    const vaultBase = `/v2/vaults/${this.vault}`;

    if (init.method === "POST" && path === `${vaultBase}/wallets`) {
      const name = `vaults/${this.vault}/wallets/${randomBytes(6).toString("hex")}`;
      const sk = new SigningKey("0x" + randomBytes(32).toString("hex"));
      const address = computeAddress(sk.publicKey);
      this.wallets.set(name, { sk, address });
      return json(200, { wallet: { name, displayName: body.displayName, evmDetails: { address } } });
    }
    if (init.method === "GET" && path.startsWith(`${vaultBase}/wallets/`)) {
      const name = path.slice(4);
      const w = this.wallets.get(name);
      return w ? json(200, { wallet: { name, evmDetails: { address: w.address } } }) : json(404, {});
    }
    if (init.method === "POST" && path === `${vaultBase}/transactions:initiate`) {
      const name = `vaults/${this.vault}/transactions/${randomBytes(6).toString("hex")}`;
      const d = body.details;
      let tx: Record<string, unknown>;
      const state = this.declineNext ? "DECLINED" : this.approvalPolls > 0 ? "AWAITING_APPROVAL" : "SIGNED";
      this.declineNext = false;
      if (d.evmPersonalSign) {
        const w = this.wallets.get(d.evmPersonalSign.fromAddress)!;
        tx = { name, state, details: { evmMessage: { type: "PERSONAL_SIGN", signature: w.sk.sign(hashMessage(d.evmPersonalSign.message)).serialized } } };
      } else if (d.evmTransaction) {
        const e = d.evmTransaction;
        this.lastEvmRequest = e;
        if (e.publish !== false) return json(400, { error: "test expects publish=false" });
        const w = this.wallets.get(e.fromAddress)!;
        const o = e.overrideParams ?? {};
        const chainId = { "networks/besu-demo": 1337n }[e.network as string] ?? 0n;
        const t = Transaction.from({
          type: o.maxFeePerGas ? 2 : 0, chainId, to: e.toAddress, value: BigInt(e.value), data: e.data,
          nonce: this.ownNonce ? Number(o.nonce) + 1 : Number(o.nonce), gasLimit: BigInt(o.gasLimit),
          ...(o.maxFeePerGas ? { maxFeePerGas: BigInt(o.maxFeePerGas), maxPriorityFeePerGas: BigInt(o.maxPriorityFeePerGas) } : { gasPrice: BigInt(o.gasPrice) }),
        });
        const sig = w.sk.sign(t.unsignedHash);
        // Utila reports v as 0/1 in some SDKs; send yParity form to exercise normalisation.
        const raw = Buffer.from(sig.serialized.slice(2), "hex");
        raw[64] -= 27;
        tx = { name, state, details: { evmTransaction: { signature: "0x" + raw.toString("hex") } } };
      } else return json(400, { error: "unsupported details" });
      this.txs.set(name, { polls: this.approvalPolls, tx });
      return json(200, { transaction: state === "SIGNED" ? tx : { name, state } });
    }
    if (init.method === "GET" && path.startsWith(`${vaultBase}/transactions/`)) {
      const name = path.slice(4);
      const t = this.txs.get(name)!;
      if (t.polls-- > 0) return json(200, { transaction: { name, state: "AWAITING_APPROVAL" } });
      return json(200, { transaction: { ...t.tx, state: "SIGNED" } });
    }
    return json(404, { error: `no route ${init.method} ${path}` });
  };

  pem(): string {
    return this.sa.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  }
}
