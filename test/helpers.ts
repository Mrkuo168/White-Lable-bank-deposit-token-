import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ROLE_ENTITLEMENTS } from "../src/auth/roles.js";

export async function testApp(extra: Record<string, string> = {}) {
  const config = loadConfig({ DEMO_MODE: "true", OTP_SEED: "test-seed-0123456789abcdef", DATA_DIR: fileURLToPath(new URL("../data", import.meta.url)), ARCHIVE_DIR: mkdtempSync(join(tmpdir(), "twdtd-archive-")), ...extra });
  return createApp(config);
}

export const maker = { empId: "1000101", name: "陳○○", role: "maker", entitlements: ROLE_ENTITLEMENTS.maker };
export const maker2 = { empId: "1000109", name: "王○○", role: "maker", entitlements: ROLE_ENTITLEMENTS.maker };
export const checker = { empId: "1000102", name: "張○○", role: "checker", entitlements: ROLE_ENTITLEMENTS.checker };
export const auditor = { empId: "1000201", name: "黃○○", role: "audit", entitlements: ROLE_ENTITLEMENTS.audit };
export const admin = { empId: "1000301", name: "林○○", role: "admin", entitlements: ROLE_ENTITLEMENTS.admin };
