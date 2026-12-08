import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CantonExternalAdapter, CantonContracts, InteractiveSubmissionClient, partyFingerprint } from "../../src/infra/canton/interactiveSubmission.js";
import { cantonDecoder, simDecoder } from "../../src/pillars/custody/decoders.js";
import { DevCustody } from "../../src/pillars/custody/devCustody.js";
import { DemoApprovals } from "../../src/apps/demoApprovals.js";
import { CustodyRefusal } from "../../src/ports/custody.js";
import { intentHash, LedgerIntent } from "../../src/ports/intent.js";
import { LedgerRefusal } from "../../src/ports/ledger.js";

/** D-3: Canton external party via JSON Ledger API v2 interactive submission (fake participant). */
const ISSUER = "issuer::1220aa";
const ALICE = "alice::1220bb";
const HASH = Buffer.alloc(32, 7).toString("base64");
const NOW = new Date("2026-12-08T06:00:00Z");

function participant(opts: { failExecute?: string } = {}) {
  const calls: Array<{ path: string; body: any }> = [];
  let executed = false;
  const fetchImpl = (async (url: string, init: any) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (path.endsWith("/prepare")) return json(200, { preparedTransaction: "cHJlcGFyZWQ=", preparedTransactionHash: HASH, hashingSchemeVersion: "HASHING_SCHEME_VERSION_V2" });
    if (path.endsWith("/execute")) {
      if (opts.failExecute) return json(400, { code: opts.failExecute });
      executed = true;
      return json(200, {});
    }
    if (path.endsWith("/ledger-end")) return json(200, { offset: 42 });
    return json(404, {});
  }) as unknown as typeof fetch;
  const ev = (contractId: string, createArgument: any = {}) => ({ contractId, templateId: "t", createArgument, signatories: [] });
  const contracts: CantonContracts = {
    issuerConfig: async () => ev("cfg#1"),
    supplyState: async () => ev("sup#1"),
    account: async (o) => ev(`acct#${o}`),
    kyc: async (s) => ev(`kyc#${s}`),
    selectHoldings: async () => ["h#1"],
    balance: async () => "0.0",
    totalSupply: async () => "100.0",
    receipt: async (id) => (executed ? ev(`rcpt#${id}`) : undefined),
  };
  return { calls, fetchImpl, contracts };
}

async function setup(decoders = [simDecoder, cantonDecoder({ trustPreparingParticipant: true })], p = participant()) {
  const custody = new DevCustody({ decoders, clock: () => NOW });
  const key = await custody.createKey({ keyRef: "k:T1m:DEMO", tier: "T1m", algo: "ED25519", backend: "SOFTWARE", policyId: "POL-T1m" });
  const approvals = new DemoApprovals((d) => custody.registerDevice(d), () => NOW);
  const adapter = new CantonExternalAdapter({
    ledgerId: "canton-1", client: new InteractiveSubmissionClient({ baseUrl: "http://p:7575", userId: "ops", fetchImpl: p.fetchImpl }),
    contracts: p.contracts, packageName: "deposit-token", issuerParty: ISSUER, asset: "TWDTD",
    parties: { alice: ALICE }, keyRefs: { [ISSUER]: "k:T1m:DEMO" }, clock: () => NOW, pollMs: 1, maxPolls: 2,
  });
  const intent: LedgerIntent = {
    intentId: "0190a000-0000-7000-8000-0000000000c1", businessRef: "C-1", type: "MINT", asset: "TWDTD",
    legs: [{ from: "", to: "alice", amount: "100.00", scale: 2 }], valueTime: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 600_000).toISOString(), ruleDecisionHash: "ab".repeat(32), requiredCapabilities: ["TOKEN_BASIC"],
  };
  const h = intentHash(intent);
  const appr = [approvals.assertion("1000101", "MAKER", h), approvals.assertion("1000102", "CHECKER", h)];
  return { custody, key, adapter, intent, appr, p };
}

const collect = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

describe("Canton interactive submission (D-3)", () => {
  it("prepare → custody signs the prepared-transaction hash with the issuer's own key → execute → FINAL", async () => {
    const { custody, key, adapter, intent, appr, p } = await setup();
    const payload = await adapter.prepare(intent);
    expect(p.calls[0].body).toMatchObject({ commandId: intent.intentId, actAs: [ISSUER], userId: "ops" });
    expect(p.calls[0].body.commands[0].ExerciseCommand.choice).toBe("Account_Credit");
    expect(payload.digests[0]).toBe(Buffer.from(HASH, "base64").toString("hex"));
    const r = await custody.sign({ requestId: "r", keyRef: "k:T1m:DEMO", payload, intent, approvals: appr, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt });
    await adapter.submit(payload, r.signatures);
    const exec = p.calls.find((c) => c.path.endsWith("/execute"))!.body;
    const s = exec.partySignatures.signatures[0];
    expect(s.party).toBe(ISSUER);
    expect(s.signatures[0]).toMatchObject({ format: "SIGNATURE_FORMAT_CONCAT", signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519", signedBy: "1220aa" });
    const pub = createPublicKey({ key: Buffer.from(key.publicKey, "base64"), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(HASH, "base64"), pub, Buffer.from(s.signatures[0].signature, "base64"))).toBe(true);
    const states = (await collect(adapter.track(intent.intentId))).map((e) => e.state);
    expect(states).toEqual(["SUBMITTED", "FINAL"]);
    expect(await adapter.isExecuted(intent.intentId)).toBe(true);
  });

  it("fail-closed: without a trusted decoder the key pillar refuses to sign Canton payloads", async () => {
    const { custody, adapter, intent, appr } = await setup([simDecoder, cantonDecoder({ trustPreparingParticipant: false })]);
    const payload = await adapter.prepare(intent);
    const err = await custody.sign({ requestId: "r", keyRef: "k:T1m:DEMO", payload, intent, approvals: appr, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt }).catch((e) => e);
    expect(err).toBeInstanceOf(CustodyRefusal);
    expect((err as CustodyRefusal).gate).toBe(2);
  });

  it("participant rejection is normalised; ATOMIC is refused as CAPABILITY_MISSING; fingerprint parsing", async () => {
    const { custody, adapter, intent, appr } = await setup(undefined, participant({ failExecute: "INVALID_SIGNATURE" }));
    const payload = await adapter.prepare(intent);
    const r = await custody.sign({ requestId: "r", keyRef: "k:T1m:DEMO", payload, intent, approvals: appr, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt });
    await adapter.submit(payload, r.signatures);
    const ev = await collect(adapter.track(intent.intentId));
    expect(ev.at(-1)).toMatchObject({ state: "REJECTED", reason: "BAD_SIGNATURE" });
    await expect(adapter.prepare({ ...intent, type: "ATOMIC" })).rejects.toBeInstanceOf(LedgerRefusal);
    expect(partyFingerprint(ALICE)).toBe("1220bb");
    expect(() => partyFingerprint("nofp")).toThrow();
  });
});
