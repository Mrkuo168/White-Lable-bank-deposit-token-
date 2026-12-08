import { readFileSync } from "node:fs";
import type { GateOptions } from "../gates.js";
import { ProviderCustody } from "../providerCustody.js";
import { DfnsSigner } from "./dfns.js";
import type { RemoteSigner } from "./types.js";
import { UtilaSigner } from "./utila.js";

/**
 * Builds ProviderCustody from environment variables (secrets come from the
 * vault / K8s secret, never from the repo):
 *
 *   DFNS_AUTH_TOKEN, DFNS_CRED_ID, DFNS_CRED_KEY_FILE | DFNS_CRED_KEY_PEM
 *   DFNS_BASE_URL (default https://api.dfns.io), DFNS_APP_ORIGIN
 *   DFNS_HSM_KEY_EXTRAS   JSON merged into POST /keys for HSM keys (tenant HSM store)
 *   DFNS_MPC=1            also register dfns-mpc (Ed25519 / Canton operational keys)
 *   UTILA_VAULT_ID, UTILA_SA_EMAIL, UTILA_SA_KEY_FILE | UTILA_SA_KEY_PEM
 *   UTILA_NETWORKS        JSON chainId → "networks/…"
 *   UTILA_BASE_URL (default https://api.utila.io)
 *   CUSTODY_BINDINGS      JSON keyRef → provider key id (keys from a ceremony)
 */
export function providerCustodyFromEnv(env: NodeJS.ProcessEnv, gates: GateOptions = {}): ProviderCustody {
  const signers: RemoteSigner[] = [];
  const secret = (pem?: string, file?: string) => (file ? readFileSync(file, "utf8") : pem);
  const dfnsKey = secret(env.DFNS_CRED_KEY_PEM, env.DFNS_CRED_KEY_FILE);
  if (env.DFNS_AUTH_TOKEN && env.DFNS_CRED_ID && dfnsKey) {
    const common = { baseUrl: env.DFNS_BASE_URL, authToken: env.DFNS_AUTH_TOKEN, credentialId: env.DFNS_CRED_ID, credentialKey: dfnsKey, appOrigin: env.DFNS_APP_ORIGIN };
    signers.push(new DfnsSigner({ ...common, backend: "HSM", keyCreateExtras: env.DFNS_HSM_KEY_EXTRAS ? JSON.parse(env.DFNS_HSM_KEY_EXTRAS) : undefined }));
    if (env.DFNS_MPC === "1") signers.push(new DfnsSigner({ ...common, backend: "MPC" }));
  }
  const utilaKey = secret(env.UTILA_SA_KEY_PEM, env.UTILA_SA_KEY_FILE);
  if (env.UTILA_VAULT_ID && env.UTILA_SA_EMAIL && utilaKey) {
    signers.push(new UtilaSigner({ baseUrl: env.UTILA_BASE_URL, vaultId: env.UTILA_VAULT_ID, serviceAccountEmail: env.UTILA_SA_EMAIL, privateKey: utilaKey, networks: JSON.parse(env.UTILA_NETWORKS ?? "{}") }));
  }
  if (!signers.length) throw new Error("CUSTODY=providers but neither Dfns (DFNS_*) nor Utila (UTILA_*) is configured");
  return new ProviderCustody({ ...gates, signers, bindings: env.CUSTODY_BINDINGS ? JSON.parse(env.CUSTODY_BINDINGS) : undefined });
}
