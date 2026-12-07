import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface AppConfig {
  port: number;
  host: string;
  demoMode: boolean;
  cookieSecure: boolean;
  /** Number of trusted proxies that append to X-Forwarded-For (Cloud Run: 1; HTTPS LB + Cloud Run: 2). */
  trustProxyHops: number;
  dataDir: string;
  pam: { provider: "mock" | "http"; groupPrefix: string; baseUrl?: string; token?: string; identityPath?: string };
  otpSeed: string;
  bankSignerKey?: string;
  coreReserveTwd: number;
  /** Bearer token for GET /metrics (Prometheus). Unset: no metrics listener is started. */
  metricsToken?: string;
  /** Separate port for /metrics, never routed by the Ingress. */
  metricsPort: number;
  /** Mirror every audit entry to stdout as one JSON line (for Loki / Wazuh / SIEM). */
  auditStdout: boolean;
  besu: {
    mode: "sim" | "live";
    chainId: number;
    rpcUrl?: string;
    settlementContract: string;
    tokenAddress: string;
    relayerKey?: string;
    walletAddresses?: Record<string, string>;
  };
  canton: {
    mode: "sim" | "live";
    ledgerUrl?: string;
    userId: string;
    token?: string;
    packageName: string;
    symbol: string;
    parties?: Record<string, string>;
  };
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

function readJson(path: string | undefined): Record<string, string> | undefined {
  return path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** Placeholder contract addresses for the simulated Besu network. */
const SIM_SETTLEMENT = "0x5e771e0000000000000000000000000000000001";
const SIM_TOKEN = "0x70ce000000000000000000000000000000000002";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const demoMode = bool(env.DEMO_MODE, true);
  const besuMode = env.BESU_MODE === "live" ? "live" : "sim";
  const cantonMode = env.CANTON_MODE === "live" ? "live" : "sim";
  const otpSeed = env.OTP_SEED?.trim() || (demoMode ? randomBytes(32).toString("hex") : "");
  if (!otpSeed) throw new Error("OTP_SEED is required when DEMO_MODE=false");
  const pamProvider = env.PAM_PROVIDER === "http" ? "http" : "mock";
  if (!demoMode && pamProvider === "mock") throw new Error("PAM_PROVIDER=mock is only allowed with DEMO_MODE=true");
  if (!demoMode) {
    // Fail closed: the demo directory accepts any password. A production
    // IdentityProvider (AD/LDAPS, or IAP/OIDC federated to AD) must be wired
    // in src/auth/directory.ts before DEMO_MODE can be turned off.
    throw new Error("DEMO_MODE=false needs a production IdentityProvider; see docs/PAM-INTEGRATION.md");
  }
  if (besuMode === "live" && !(env.BESU_RPC_URL && env.BESU_SETTLEMENT_CONTRACT && env.BESU_TOKEN_ADDRESS)) {
    throw new Error("BESU_MODE=live needs BESU_RPC_URL, BESU_SETTLEMENT_CONTRACT and BESU_TOKEN_ADDRESS");
  }
  if (cantonMode === "live" && !(env.CANTON_LEDGER_URL && env.CANTON_PARTIES_FILE)) {
    throw new Error("CANTON_MODE=live needs CANTON_LEDGER_URL and CANTON_PARTIES_FILE");
  }
  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || "0.0.0.0",
    demoMode,
    cookieSecure: bool(env.COOKIE_SECURE, !demoMode),
    trustProxyHops: Math.max(0, Math.floor(Number(env.TRUST_PROXY_HOPS || 0))),
    dataDir: resolve(env.DATA_DIR || "data"),
    pam: {
      provider: pamProvider,
      groupPrefix: env.PAM_GROUP_PREFIX || "DEMOBANK-TWDTD",
      baseUrl: env.PAM_BASE_URL,
      token: env.PAM_TOKEN,
      identityPath: env.PAM_IDENTITY_PATH,
    },
    otpSeed,
    bankSignerKey: env.BANK_SIGNER_KEY?.trim() || undefined,
    coreReserveTwd: Number(env.CORE_RESERVE_TWD || 50_000_000_000),
    metricsToken: env.METRICS_TOKEN?.trim() || undefined,
    metricsPort: Number(env.METRICS_PORT || 9464),
    auditStdout: bool(env.AUDIT_STDOUT, true),
    besu: {
      mode: besuMode,
      chainId: Number(env.BESU_CHAIN_ID || 70924),
      rpcUrl: env.BESU_RPC_URL,
      settlementContract: env.BESU_SETTLEMENT_CONTRACT || SIM_SETTLEMENT,
      tokenAddress: env.BESU_TOKEN_ADDRESS || SIM_TOKEN,
      relayerKey: env.BESU_RELAYER_KEY || undefined,
      walletAddresses: readJson(env.BESU_WALLETS_FILE),
    },
    canton: {
      mode: cantonMode,
      ledgerUrl: env.CANTON_LEDGER_URL,
      userId: env.CANTON_USER_ID || "demo-bank-relayer",
      token: env.CANTON_TOKEN || undefined,
      packageName: env.CANTON_PACKAGE_NAME || "deposit-token",
      symbol: env.CANTON_SYMBOL || "TWDTD",
      parties: readJson(env.CANTON_PARTIES_FILE),
    },
  };
}
