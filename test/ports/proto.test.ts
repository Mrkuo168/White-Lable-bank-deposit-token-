import { describe, expect, it } from "vitest";
import protobuf from "protobufjs";
import { fileURLToPath } from "node:url";
import { SimLedgerAdapter } from "../../src/infra/sim/simLedgerAdapter.js";
import { DevCustody } from "../../src/pillars/custody/devCustody.js";
import { SimCoreBanking } from "../../src/pillars/core-banking/simCoreBanking.js";
import { SimCompliance } from "../../src/pillars/compliance/simCompliance.js";
import type { LedgerIntent } from "../../src/ports/intent.js";

/** Language-neutral port definitions (proto/twdtd/v1) stay in step with the TypeScript ports. */
const root = fileURLToPath(new URL("../../proto", import.meta.url));

async function load() {
  const r = new protobuf.Root();
  r.resolvePath = (_origin, target) => `${root}/${target}`;
  await r.load(["twdtd/v1/intent.proto", "twdtd/v1/ledger.proto", "twdtd/v1/custody.proto", "twdtd/v1/core_banking.proto", "twdtd/v1/compliance.proto"], { keepCase: false });
  r.resolveAll();
  return r;
}

const camel = (s: string) => s[0].toLowerCase() + s.slice(1);

describe("proto/twdtd/v1 ↔ TypeScript ports", () => {
  const cases: Array<[string, () => object]> = [
    ["LedgerPort", () => new SimLedgerAdapter()],
    ["CustodyPort", () => new DevCustody()],
    ["CoreBankingPort", () => new SimCoreBanking(() => new Date())],
    ["CompliancePort", () => new SimCompliance(() => new Date())],
  ];
  for (const [svc, make] of cases) {
    it(`${svc}: every rpc is implemented by the reference adapter`, async () => {
      const s = (await load()).lookupService(`twdtd.v1.${svc}`);
      const impl = make() as Record<string, unknown>;
      const missing = Object.keys(s.methods).map(camel).filter((m) => typeof impl[m] !== "function");
      expect(missing).toEqual([]);
    });
  }

  it("LedgerIntent message carries every field of the TypeScript intent (and no chainId / EIP-712 domain)", async () => {
    const t = (await load()).lookupType("twdtd.v1.LedgerIntent");
    const sample: Required<LedgerIntent> = {
      intentId: "", businessRef: "", type: "MINT", asset: "", legs: [], contract: { specId: "", version: "", call: "", args: {} },
      valueTime: "", expiresAt: "", ruleDecisionHash: "", requiredCapabilities: [], memo: "",
    };
    expect(Object.keys(sample).filter((k) => !t.fields[k])).toEqual([]);
    expect(Object.keys(t.fields).filter((k) => /chain|domain|eip/i.test(k))).toEqual([]);
  });
});
