import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ApiAuthConfig } from "./auth/apiClient.js";
import type { WebhookConfig } from "./notify/webhooks.js";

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
  /** System-to-system API (OAuth 2.0 bearer JWT, optional mTLS binding). Unset: /api/v1 is closed. */
  api?: ApiAuthConfig;
  /** Outbound notifications (R-15). Unset: no webhooks are sent. */
  webhooks?: WebhookConfig;
  /** Overrides for the mint/burn anomaly rules (tuning per environment, e.g. a load-test stage). */
  anomaly: Partial<{ windowMinutes: number; velocityMax: number; duplicateWindowMinutes: number; makerBurstMax: number; makerBurstWindowMinutes: number }>;
  /** Requests per minute per source IP for state-changing calls (console). */
  writeRatePerMin: number;
  batch: {
    /** "internal": in-process scheduler; "external": only API / CLI triggers (Control-M, K8s CronJob). */
    scheduler: "internal" | "external";
    /** Business time zone for business dates and the daily schedule. */
    timeZone: string;
  };
  housekeeping: {
    archiveDir: string;
    /** Terminal requests older than this move from the online store to the archive. */
    onlineDays: number;
  };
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

function apiConfig(env: NodeJS.ProcessEnv): ApiAuthConfig | undefined {
  if (!env.API_JWKS_FILE) return undefined;
  if (!env.API_JWT_ISSUER || !env.API_JWT_AUDIENCE) throw new Error("API_JWKS_FILE needs API_JWT_ISSUER and API_JWT_AUDIENCE");
  return {
    issuer: env.API_JWT_ISSUER,
    audience: env.API_JWT_AUDIENCE,
    jwks: JSON.parse(readFileSync(env.API_JWKS_FILE, "utf8")),
    allowedClients: env.API_ALLOWED_CLIENTS?.split(",").map((x) => x.trim()).filter(Boolean),
    requireMtls: bool(env.API_REQUIRE_MTLS, false),
    clientCertHeader: env.API_CLIENT_CERT_HEADER?.trim().toLowerCase() || undefined,
    clockSkewSec: Number(env.API_CLOCK_SKEW_SEC || 60),
    maxLifetimeSec: Number(env.API_MAX_TOKEN_LIFETIME_SEC || 3600),
  };
}

function webhookConfig(env: NodeJS.ProcessEnv, demoMode: boolean): WebhookConfig | undefined {
  if (!env.WEBHOOK_SUBSCRIPTIONS_FILE) return undefined;
  const subs = JSON.parse(readFileSync(env.WEBHOOK_SUBSCRIPTIONS_FILE, "utf8"));
  if (!Array.isArray(subs)) throw new Error("WEBHOOK_SUBSCRIPTIONS_FILE must hold a JSON array");
  return {
    subscriptions: subs,
    allowedHosts: (env.WEBHOOK_ALLOWED_HOSTS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    // Plain-http loopback receivers are for tests / local demos only.
    allowHttpLoopback: demoMode && bool(env.WEBHOOK_ALLOW_HTTP_LOOPBACK, false),
    timeoutMs: Number(env.WEBHOOK_TIMEOUT_MS || 5000),
  };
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
    api: apiConfig(env),
    webhooks: webhookConfig(env, demoMode),
    writeRatePerMin: Math.max(1, Number(env.WRITE_RATE_PER_MIN || 120)),
    anomaly: Object.fromEntries(
      (
        [
          ["windowMinutes", env.ANOMALY_WINDOW_MIN],
          ["velocityMax", env.ANOMALY_VELOCITY_MAX_TWD],
          ["duplicateWindowMinutes", env.ANOMALY_DUPLICATE_WINDOW_MIN],
          ["makerBurstMax", env.ANOMALY_MAKER_BURST_MAX],
          ["makerBurstWindowMinutes", env.ANOMALY_MAKER_BURST_WINDOW_MIN],
        ] as const
      )
        .filter(([, v]) => v !== undefined && v !== "" && Number.isSafeInteger(Number(v)) && Number(v) > 0)
        .map(([k, v]) => [k, Number(v)])
    ),
    batch: {
      scheduler: env.BATCH_SCHEDULER === "external" ? "external" : "internal",
      timeZone: env.BUSINESS_TZ || "Asia/Taipei",
    },
    housekeeping: {
      archiveDir: resolve(env.ARCHIVE_DIR || "var/archive"),
      onlineDays: Math.max(1, Number(env.HK_ONLINE_DAYS || 395)),
    },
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
