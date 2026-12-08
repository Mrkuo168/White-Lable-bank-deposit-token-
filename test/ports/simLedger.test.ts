import { describe } from "vitest";
import { SimLedgerAdapter } from "../../src/infra/sim/simLedgerAdapter.js";
import { ledgerPortContract } from "./ledgerPortContract.js";

describe("LedgerPort contract — Sim Adapter", () => {
  ledgerPortContract("sim", async () => ({ ledger: new SimLedgerAdapter() }));
});
