import { createHash, createPublicKey, KeyObject, verify as cryptoVerify, X509Certificate } from "node:crypto";
import { HttpError } from "../util.js";

/**
 * System-to-system API authentication (bank requirement R-14).
 *
 * Callers (core banking, ERP, the bank's API gateway, the batch scheduler) use
 * OAuth 2.0 Client Credentials against the bank's authorization server and send
 * the access token as `Authorization: Bearer <JWT>`. This module only verifies
 * tokens; it never issues them.
 *
 * Checks: signature (RS256 / PS256 / ES256 against the configured JWKS), `iss`,
 * `aud`, `exp` / `nbf` with clock skew, a scope per endpoint, and an optional
 * client allowlist. With mutual TLS at the ingress, tokens can be bound to the
 * client certificate (RFC 8705 `cnf["x5t#S256"]`): the ingress forwards the
 * verified certificate, and a stolen token is useless without the private key.
 */

export const API_SCOPES = {
  REQUESTS_READ: "twdtd.requests.read",
  LEDGER_READ: "twdtd.ledger.read",
  BATCH_RUN: "twdtd.batch.run",
  WEBHOOKS_MANAGE: "twdtd.webhooks.manage",
} as const;
export type ApiScope = (typeof API_SCOPES)[keyof typeof API_SCOPES];

export interface ApiAuthConfig {
  /**
   * Header carrying the client certificate verified by the ingress (Traefik
   * passTLSClientCert: x-forwarded-tls-client-cert). Only set this when the
   * ingress overwrites the header; otherwise a caller could forge it.
   */
  clientCertHeader?: string;
  issuer: string;
  audience: string;
  /** JWKS document ({ keys: [...] }) of the bank's authorization server. */
  jwks: { keys: Array<Record<string, unknown>> };
  /** Optional allowlist of client ids (`azp` / `client_id` / `sub`). */
  allowedClients?: string[];
  /** Reject tokens that are not bound to a client certificate. */
  requireMtls: boolean;
  clockSkewSec: number;
  /** Longest accepted token lifetime (exp - iat), to refuse long-lived tokens. */
  maxLifetimeSec: number;
}

export interface ApiClient {
  clientId: string;
  scopes: string[];
  tokenId?: string;
  certThumbprint?: string;
}

const ALGS: Record<string, { hash: string; kty: string; pss?: boolean; dsa?: "ieee-p1363" }> = {
  RS256: { hash: "sha256", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", dsa: "ieee-p1363" },
};

function b64urlJson(part: string): any {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

const unauthorized = (msg: string) => new HttpError(401, "API_UNAUTHENTICATED", msg);

export class ApiAuthenticator {
  private readonly keys = new Map<string, { key: KeyObject; kty: string }>();

  constructor(readonly cfg: ApiAuthConfig, private readonly now: () => number = () => Date.now()) {
    for (const jwk of cfg.jwks.keys ?? []) {
      const kid = String(jwk.kid ?? "");
      if (!kid || (jwk.use && jwk.use !== "sig")) continue;
      // Public parameters only: a JWKS that carries a private key is a misconfiguration.
      if ("d" in jwk) throw new Error(`JWKS key ${kid} contains private key material`);
      this.keys.set(kid, { key: createPublicKey({ key: jwk as any, format: "jwk" }), kty: String(jwk.kty) });
    }
    if (!this.keys.size) throw new Error("API JWKS has no usable signing keys");
  }

  /**
   * @param authorization the Authorization header
   * @param clientCertPem the client certificate as verified by the ingress
   *        (Traefik passTLSClientCert, URL-encoded PEM body), if any
   */
  authenticate(authorization: string | undefined, clientCertPem: string | undefined, scope: ApiScope): ApiClient {
    const header = String(authorization ?? "");
    if (!header.startsWith("Bearer ")) throw unauthorized("需要 Bearer access token");
    const token = header.slice(7).trim();
    const parts = token.split(".");
    if (parts.length !== 3 || token.length > 8192) throw unauthorized("token 格式錯誤");
    const [h, p, sig] = parts;
    const head = b64urlJson(h);
    const claims = b64urlJson(p);
    if (!head || !claims || typeof claims !== "object") throw unauthorized("token 格式錯誤");

    const alg = ALGS[String(head.alg)];
    if (!alg) throw unauthorized("不支援的簽章演算法"); // refuses "none" and HS*
    const entry = this.keys.get(String(head.kid ?? ""));
    if (!entry || entry.kty !== alg.kty) throw unauthorized("未知的簽章金鑰");
    const ok = cryptoVerify(
      alg.hash,
      Buffer.from(`${h}.${p}`),
      alg.pss ? { key: entry.key, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: 32 } : alg.dsa ? { key: entry.key, dsaEncoding: alg.dsa } : entry.key,
      Buffer.from(sig, "base64url")
    );
    if (!ok) throw unauthorized("token 簽章驗證失敗");

    const now = Math.floor(this.now() / 1000);
    const skew = this.cfg.clockSkewSec;
    if (claims.iss !== this.cfg.issuer) throw unauthorized("token 發行者不符");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.audience)) throw unauthorized("token 對象不符");
    if (!Number.isFinite(claims.exp) || now > claims.exp + skew) throw unauthorized("token 已過期");
    if (Number.isFinite(claims.nbf) && now + skew < claims.nbf) throw unauthorized("token 尚未生效");
    if (Number.isFinite(claims.iat) && claims.exp - claims.iat > this.cfg.maxLifetimeSec) throw unauthorized("token 有效期過長");

    const clientId = String(claims.azp ?? claims.client_id ?? claims.sub ?? "");
    if (!clientId) throw unauthorized("token 缺少用戶端識別");
    if (this.cfg.allowedClients?.length && !this.cfg.allowedClients.includes(clientId)) {
      throw new HttpError(403, "API_FORBIDDEN", "此用戶端未獲授權");
    }

    // Certificate binding (RFC 8705).
    const bound = claims.cnf?.["x5t#S256"];
    let certThumbprint: string | undefined;
    if (clientCertPem) certThumbprint = certificateThumbprint(clientCertPem);
    if (bound !== undefined || this.cfg.requireMtls) {
      if (!bound) throw unauthorized("token 未綁定用戶端憑證");
      if (!certThumbprint) throw unauthorized("需要 mTLS 用戶端憑證");
      if (certThumbprint !== bound) throw unauthorized("用戶端憑證與 token 不符");
    }

    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : Array.isArray(claims.scp) ? claims.scp.map(String) : [];
    if (!scopes.includes(scope)) throw new HttpError(403, "API_FORBIDDEN", `缺少 scope ${scope}`);
    return { clientId, scopes, tokenId: typeof claims.jti === "string" ? claims.jti : undefined, certThumbprint };
  }
}

/**
 * SHA-256 thumbprint (base64url) of a client certificate. Accepts a full PEM, or
 * the URL-encoded base64 body that Traefik's passTLSClientCert middleware sends
 * in X-Forwarded-Tls-Client-Cert.
 */
export function certificateThumbprint(forwarded: string): string {
  let text = forwarded.trim();
  if (!text.includes("-----BEGIN")) {
    text = decodeURIComponent(text).split(",")[0]; // first certificate of the chain = leaf
    text = `-----BEGIN CERTIFICATE-----\n${text.replace(/\s+/g, "")}\n-----END CERTIFICATE-----\n`;
  }
  try {
    const cert = new X509Certificate(text);
    return createHash("sha256").update(cert.raw).digest("base64url");
  } catch {
    throw unauthorized("用戶端憑證格式錯誤");
  }
}
