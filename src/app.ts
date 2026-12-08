import { join } from "node:path";
import { Wallet as EthersWallet } from "ethers";
import { AuditLog } from "./audit/auditLog.js";
import { AuthService, DEFAULT_AUTH_CONFIG } from "./auth/authService.js";
import { DemoDirectory } from "./auth/directory.js";
import { TotpVerifier } from "./auth/otp.js";
import { HttpPamProvider, MockPamProvider, PamProvider } from "./auth/pam.js";
import { ROLE_ENTITLEMENTS } from "./auth/roles.js";
import { BesuLiveAdapter } from "./chains/besu/adapter.js";
import { CantonLiveAdapter } from "./chains/canton/adapter.js";
import { LedgerClient } from "./chains/canton/ledgerClient.js";
import { besuProfile, cantonProfile } from "./chains/profile.js";
import { ChainRouter } from "./chains/router.js";
import { LocalKeySigner } from "./chains/signer.js";
import { ROLE_ALL, SimBesuAdapter } from "./chains/sim/besuSim.js";
import { signerRoles } from "./chains/verify.js";
import { SimCantonAdapter } from "./chains/sim/cantonSim.js";
import { ChainAdapter, CHAIN } from "./chains/types.js";
import { AppConfig } from "./config.js";
import { MockCoreBanking } from "./domain/coreBanking.js";
import { OperationsService, RequestInput } from "./domain/operations.js";
import { WalletRegistry } from "./domain/wallets.js";
import { simCantonParty } from "./domain/wallets.js";
import { SecurityMetrics } from "./security/metrics.js";
import { ApiAuthenticator } from "./auth/apiClient.js";
import { ArchiveStore } from "./batch/archive.js";
import { createBatch } from "./batch/jobs.js";
import { BatchRunner } from "./batch/runner.js";
import { WebhookDispatcher } from "./notify/webhooks.js";
import { buildProgrammablePlatform } from "./compose.js";
import type { ProgrammablePlatform } from "./platform/platform.js";
import type { ScenarioRun } from "./apps/scenarios.js";

export interface App {
  config: AppConfig;
  audit: AuditLog;
  auth: AuthService;
  otp: TotpVerifier;
  pam: PamProvider;
  ops: OperationsService;
  router: ChainRouter;
  wallets: WalletRegistry;
  core: MockCoreBanking;
  signer: LocalKeySigner;
  metrics: SecurityMetrics;
  batch: BatchRunner;
  webhooks?: WebhookDispatcher;
  archive: ArchiveStore;
  /** System-to-system API authenticator; undefined = /api/v1 closed. */
  apiAuth?: ApiAuthenticator;
  /** Client application scenarios (programmable deposit tokens, simulated ledger). */
  programmable: ProgrammablePlatform;
  scenarioRuns: ScenarioRun[];
}

export async function createApp(config: AppConfig): Promise<App> {
  const audit = new AuditLog();
  const metrics = new SecurityMetrics();
  metrics.attach({ audit });
  const otp = new TotpVerifier(config.otpSeed);
  const pam: PamProvider =
    config.pam.provider === "http"
      ? new HttpPamProvider({ baseUrl: config.pam.baseUrl!, token: config.pam.token!, identityPath: config.pam.identityPath })
      : MockPamProvider.fromFile(join(config.dataDir, "pam-directory.json"));
  const auth = new AuthService(new DemoDirectory(), otp, pam, audit, { ...DEFAULT_AUTH_CONFIG, pamGroupPrefix: config.pam.groupPrefix });

  const wallets = WalletRegistry.load({
    walletsFile: join(config.dataDir, "wallets.json"),
    besuAddresses: config.besu.walletAddresses,
    cantonParties: config.canton.parties,
  });
  const signer = new LocalKeySigner(config.bankSignerKey);

  // --- Besu route
  const bProfile = besuProfile({ chainId: config.besu.chainId, settlementContract: config.besu.settlementContract, tokenAddress: config.besu.tokenAddress });
  const besu: ChainAdapter =
    config.besu.mode === "live"
      ? new BesuLiveAdapter({
          rpcUrl: config.besu.rpcUrl!,
          settlementContract: config.besu.settlementContract,
          tokenAddress: config.besu.tokenAddress,
          relayer: config.besu.relayerKey ? (p) => new EthersWallet(config.besu.relayerKey!, p) : undefined,
        })
      : new SimBesuAdapter(bProfile, new Map([[signer.address(), ROLE_ALL]]));

  // --- Canton route
  const issuerParty = config.canton.parties?.issuer ?? simCantonParty("DemoBank");
  const cProfile = cantonProfile({ issuerParty, symbol: config.canton.symbol });
  const onboarded = wallets.all().filter((w) => w.whitelisted).map((w) => w.cantonParty);
  const canton: ChainAdapter =
    config.canton.mode === "live"
      ? new CantonLiveAdapter({
          ledger: new LedgerClient({
            baseUrl: config.canton.ledgerUrl!,
            userId: config.canton.userId,
            token: config.canton.token ? async () => config.canton.token : undefined,
          }),
          packageName: config.canton.packageName,
          issuerParty,
          symbol: config.canton.symbol,
          ledgerUrl: config.canton.ledgerUrl!,
          profile: cProfile,
          signerRoles: signerRoles([[signer.address(), ROLE_ALL]]),
        })
      : new SimCantonAdapter({
          profile: cProfile,
          issuerParty,
          relayerActAs: new Set([issuerParty, ...wallets.all().map((w) => w.cantonParty)]),
          accounts: new Set(onboarded),
          kyc: new Set(onboarded),
          supplyCap: BigInt(10_000_000_000) * 10n ** 18n,
          signerRoles: signerRoles([[signer.address(), ROLE_ALL]]),
        });

  const router = new ChainRouter({
    [CHAIN.BESU]: { adapter: besu, profile: bProfile },
    [CHAIN.CANTON]: { adapter: canton, profile: cProfile },
  });
  const core = new MockCoreBanking(config.coreReserveTwd);
  const ops = new OperationsService(wallets, router, signer, core, audit);
  ops.anomaly = { ...ops.anomaly, ...config.anomaly };

  audit.append({
    actor: "SYSTEM", actorName: "系統", role: "system", action: "SYSTEM_START", result: "INFO",
    detail: `DEMO_MODE=${config.demoMode}；PAM=${pam.name}；Besu=${besu.mode}；Canton=${canton.mode}；簽章金鑰=${signer.kind} ${signer.address()}`,
  });

  if (config.demoMode && besu.mode === "sim" && canton.mode === "sim") await seedDemo(ops);
  await ops.reconcile();
  const archive = new ArchiveStore(config.housekeeping.archiveDir);
  const batch = createBatch({ ops, audit, archive, onlineDays: config.housekeeping.onlineDays, timeZone: config.batch.timeZone });
  const apiAuth = config.api ? new ApiAuthenticator(config.api) : undefined;
  // Attached after the demo seed, so start-up data does not trigger notifications.
  const webhooks = config.webhooks ? new WebhookDispatcher(config.webhooks, audit) : undefined;
  webhooks?.attach();
  // v4 four layers + three pillars (SA/SD v4): composition root in compose.ts.
  const { platform: programmable } = await buildProgrammablePlatform({ audit });
  return { config, audit, auth, otp, pam, ops, router, wallets, core, signer, metrics, batch, archive, apiAuth, webhooks, programmable, scenarioRuns: [] };
}

/** Opening balances for the demo, created through the real maker/checker path. */
async function seedDemo(ops: OperationsService) {
  const maker = { empId: "SYSTEM", name: "系統初始化（經辦）", role: "maker", entitlements: ROLE_ENTITLEMENTS.maker };
  const checker = { empId: "SYSTEM-2", name: "系統初始化（覆核）", role: "checker", entitlements: ROLE_ENTITLEMENTS.checker };
  const steps: RequestInput[] = [
    { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 500_000_000, memo: "期初鑄造（第一批）" },
    { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 500_000_000, memo: "期初鑄造（第二批）" },
    { type: "MINT", chain: "BESU", toWallet: "HQ", amount: 400_000_000, memo: "期初鑄造" },
    { type: "ALLOCATE", chain: "CANTON", fromWallet: "HQ", toWallet: "BR-EAST", amount: 180_000_000, memo: "期初調撥" },
    { type: "ALLOCATE", chain: "CANTON", fromWallet: "HQ", toWallet: "BR-WEST", amount: 120_000_000, memo: "期初調撥" },
    { type: "ALLOCATE", chain: "BESU", fromWallet: "HQ", toWallet: "BR-NORTH", amount: 90_000_000, memo: "期初調撥" },
  ];
  await ops.seed(steps, maker, checker);
  // Pending items so the checker inbox is not empty.
  await ops.create({ ...maker, empId: "1000101", name: "陳○○" }, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 200_000_000, memo: "分行跨夜備付需求" });
  await ops.create({ ...maker, empId: "1000101", name: "陳○○" }, { type: "ALLOCATE", chain: "CANTON", fromWallet: "HQ", toWallet: "BR-EAST", amount: 50_000_000, memo: "東區分行週末提領預備" });
}
