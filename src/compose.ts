import { AuditLog } from "./audit/auditLog.js";
import { DemoApprovals } from "./apps/demoApprovals.js";
import { SimLedgerAdapter } from "./infra/sim/simLedgerAdapter.js";
import { SimCompliance } from "./pillars/compliance/simCompliance.js";
import { SimCoreBanking } from "./pillars/core-banking/simCoreBanking.js";
import { DevCustody } from "./pillars/custody/devCustody.js";
import type { GatedCustody, GateOptions } from "./pillars/custody/gates.js";
import type { CustodyPort } from "./ports/custody.js";
import { BANK, ProgrammablePlatform } from "./platform/platform.js";

/**
 * Composition root for the v4 programmable platform (the only module, with
 * app.ts, allowed to import every layer). Wires:
 *   L1 SimLedgerAdapter · 支柱 K DevCustody · 支柱 A SimCoreBanking ·
 *   支柱 C SimCompliance · L4 DemoApprovals → L3 ProgrammablePlatform
 */
/** 支柱 K factory: DevCustody by default; ProviderCustody (Dfns HSM / Utila MPC) in production. */
export type CustodyFactory = (gates: GateOptions) => GatedCustody & CustodyPort;

export async function buildProgrammablePlatform(opts: { audit: AuditLog; clock?: () => Date; custody?: CustodyFactory }) {
  let platform: ProgrammablePlatform | undefined;
  const clock = () => (platform ? platform.now() : (opts.clock ?? (() => new Date()))());
  const ledger = new SimLedgerAdapter({ ledgerId: "sim-1", clock });
  const custody = opts.custody ? opts.custody({ clock }) : new DevCustody({ clock });
  const core = new SimCoreBanking(clock);
  const compliance = new SimCompliance(clock);
  const approvals = new DemoApprovals((d) => custody.registerDevice(d), clock);
  platform = new ProgrammablePlatform({ ports: { ledger, custody, compliance, approvals }, core, compliance, audit: opts.audit, mode: "sim", clock: opts.clock });
  await platform.init();
  core.setCbReserve(BANK.DEMO, 50_000_000_000);
  core.setCbReserve(BANK.PEER, 50_000_000_000);
  return { platform, ledger, custody, core, compliance, approvals };
}
