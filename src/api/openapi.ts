import { API_SCOPES } from "../auth/apiClient.js";
import { WEBHOOK_EVENTS } from "../notify/webhooks.js";

/**
 * OpenAPI 3.1 description of the system-to-system API (R-15) and of the
 * outbound webhooks. Served at GET /api/v1/openapi.json and written to
 * docs/openapi.json by `npm run openapi` (CI checks that the file is current).
 */
export const API_VERSION = "1.1.0";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const errors = {
  "400": { $ref: "#/components/responses/BadRequest" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "429": { $ref: "#/components/responses/RateLimited" },
};
const secured = (scope: string) => [{ oauth2: [scope] }];

export function openApiDocument(): Record<string, unknown> {
  const webhookOp = (type: string, summary: string) => ({
    post: {
      operationId: `on_${type.replace(".", "_")}`,
      summary,
      description:
        "Sent as an HTTPS POST to each subscribed URL. Verify `webhook-signature` (Standard Webhooks, HMAC-SHA256 over `webhook-id.webhook-timestamp.body`) and reject timestamps older than 5 minutes. `webhook-id` is stable across retries: use it to de-duplicate. Answer 2xx within 5 s; anything else is retried with back-off (5 s, 30 s, 2 min, 10 min, 30 min, 2 h, 6 h) and then marked DEAD.",
      parameters: [
        { name: "webhook-id", in: "header", required: true, schema: { type: "string", examples: ["evt_3f2a…"] } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "integer", description: "Unix seconds" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string", examples: ["v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4="] } },
      ],
      requestBody: { required: true, content: { "application/json": { schema: { allOf: [ref("WebhookEvent"), { properties: { type: { const: type } } }] } } } },
      responses: { "2XX": { description: "Received. The body is ignored." } },
    },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "Demo Bank TWD-TD system API",
      version: API_VERSION,
      summary: "Transaction query, reconciliation, batch trigger and notification callbacks for bank systems.",
      description:
        "Bank systems (ERP gateway, core banking, enterprise scheduler, SIEM) call this API with an OAuth 2.0 client-credentials access token (JWT, RS256/ES256) from the bank IdP. When `API_REQUIRE_MTLS` is on, the token must be certificate-bound (RFC 8705 `cnf.x5t#S256`) to the client certificate presented at the ingress. Every call is written to the hash-chained audit trail with the client id and token id (jti). Amounts are integer New Taiwan dollars.",
      license: { name: "MIT-0", identifier: "MIT-0" },
    },
    jsonSchemaDialect: "https://spec.openapis.org/oas/3.1/dialect/base",
    servers: [{ url: "https://twdtd-api.example.internal", description: "Bank internal API gateway (mTLS)" }],
    security: [{ oauth2: [] }],
    tags: [
      { name: "Transactions", description: "交易查詢" },
      { name: "Ledger", description: "對帳" },
      { name: "Batch", description: "批次" },
      { name: "Notifications", description: "通知回傳（Webhook）" },
    ],
    paths: {
      "/api/v1/requests": {
        get: {
          tags: ["Transactions"],
          operationId: "listRequests",
          summary: "List mint / allocate / transfer / redeem requests",
          security: secured(API_SCOPES.REQUESTS_READ),
          parameters: [
            { name: "status", in: "query", schema: ref("RequestStatus") },
            { name: "from", in: "query", description: "Created at or after (ISO 8601).", schema: { type: "string", format: "date-time" } },
            { name: "to", in: "query", description: "Created at or before (ISO 8601).", schema: { type: "string", format: "date-time" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
          ],
          responses: {
            "200": {
              description: "Matching online requests (archived requests: use GET /api/v1/requests/{id}).",
              content: { "application/json": { schema: { type: "object", required: ["total", "requests"], properties: { total: { type: "integer" }, requests: { type: "array", items: ref("Request") } } } } },
            },
            ...errors,
          },
        },
      },
      "/api/v1/requests/{id}": {
        get: {
          tags: ["Transactions"],
          operationId: "getRequest",
          summary: "Get one request, from the online store or the archive",
          security: secured(API_SCOPES.REQUESTS_READ),
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "The request", content: { "application/json": { schema: { type: "object", required: ["request", "archived"], properties: { request: ref("Request"), archived: { type: "boolean" } } } } } },
            "404": { $ref: "#/components/responses/NotFound" },
            ...errors,
          },
        },
      },
      "/api/v1/reconciliation": {
        get: {
          tags: ["Ledger"],
          operationId: "reconcile",
          summary: "Compare on-ledger supply with the core-banking tokenised-deposit liability",
          security: secured(API_SCOPES.LEDGER_READ),
          responses: { "200": { description: "Reconciliation result", content: { "application/json": { schema: ref("Reconciliation") } } }, ...errors },
        },
      },
      "/api/v1/batch/{job}/run": {
        post: {
          tags: ["Batch"],
          operationId: "runBatchJob",
          summary: "Trigger a batch job (enterprise scheduler, e.g. Control-M)",
          description: "Idempotent per business date: a job that already succeeded for the date is skipped unless `force` is true.",
          security: secured(API_SCOPES.BATCH_RUN),
          parameters: [{ name: "job", in: "path", required: true, schema: { type: "string", enum: ["eod-reconcile", "stale-requests", "audit-anchor", "housekeeping"] } }],
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { businessDate: { type: "string", format: "date" }, force: { type: "boolean", default: false } } } } } },
          responses: { "200": { description: "Run record", content: { "application/json": { schema: { type: "object", properties: { run: ref("JobRun") } } } } }, ...errors },
        },
      },
      "/api/v1/webhooks": {
        get: {
          tags: ["Notifications"],
          operationId: "listWebhooks",
          summary: "List subscriptions (without secrets) and recent deliveries",
          security: secured(API_SCOPES.WEBHOOKS_MANAGE),
          parameters: [
            { name: "status", in: "query", schema: { type: "string", enum: ["PENDING", "RETRYING", "DELIVERED", "DEAD"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 100 } },
          ],
          responses: {
            "200": {
              description: "Subscriptions and deliveries, newest first",
              content: { "application/json": { schema: { type: "object", properties: { subscriptions: { type: "array", items: ref("WebhookSubscription") }, deliveries: { type: "array", items: ref("Delivery") } } } } },
            },
            "404": { $ref: "#/components/responses/NotFound" },
            ...errors,
          },
        },
      },
      "/api/v1/webhooks/deliveries/{id}/redeliver": {
        post: {
          tags: ["Notifications"],
          operationId: "redeliver",
          summary: "Send a delivery again (same event id)",
          security: secured(API_SCOPES.WEBHOOKS_MANAGE),
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Delivery after the attempt", content: { "application/json": { schema: { type: "object", properties: { delivery: ref("Delivery") } } } } },
            "404": { $ref: "#/components/responses/NotFound" },
            "409": { description: "Delivery is in flight", content: { "application/json": { schema: ref("Error") } } },
            ...errors,
          },
        },
      },
      "/api/v1/openapi.json": {
        get: { operationId: "openapi", summary: "This document", security: [], responses: { "200": { description: "OpenAPI 3.1 document", content: { "application/json": { schema: { type: "object" } } } } } },
      },
    },
    webhooks: {
      "request.created": webhookOp("request.created", "A maker submitted a request"),
      "request.approved": webhookOp("request.approved", "A checker approved a request (step-up OTP verified)"),
      "request.rejected": webhookOp("request.rejected", "A checker rejected a request"),
      "request.cancelled": webhookOp("request.cancelled", "The maker cancelled a pending request"),
      "request.settled": webhookOp("request.settled", "The ledger confirmed the transaction"),
      "request.failed": webhookOp("request.failed", "Settlement failed; any earmark was released"),
      "system.intake_paused": webhookOp("system.intake_paused", "Kill switch on, or the supply/liability invariant broke"),
      "system.intake_resumed": webhookOp("system.intake_resumed", "Kill switch off"),
      "batch.completed": webhookOp("batch.completed", "A batch job succeeded"),
      "batch.failed": webhookOp("batch.failed", "A batch job failed after its retries"),
    },
    components: {
      securitySchemes: {
        oauth2: {
          type: "oauth2",
          description: "Client credentials at the bank IdP. Tokens: JWT, RS256 or ES256, lifetime ≤ 1 h, audience = this API.",
          flows: {
            clientCredentials: {
              tokenUrl: "https://idp.example.internal/oauth2/token",
              scopes: {
                [API_SCOPES.REQUESTS_READ]: "Query requests (交易查詢)",
                [API_SCOPES.LEDGER_READ]: "Reconciliation (對帳)",
                [API_SCOPES.BATCH_RUN]: "Trigger batch jobs (批次觸發)",
                [API_SCOPES.WEBHOOKS_MANAGE]: "Read the notification log and redeliver (通知管理)",
              },
            },
          },
        },
      },
      responses: {
        BadRequest: { description: "Invalid input", content: { "application/json": { schema: ref("Error") } } },
        Unauthorized: { description: "Missing, expired or invalid token, or certificate binding mismatch", content: { "application/json": { schema: ref("Error") } } },
        Forbidden: { description: "Token lacks the scope, or the client is not on the allowlist", content: { "application/json": { schema: ref("Error") } } },
        NotFound: { description: "Not found (also returned for the whole /api/v1 when the API is not configured)", content: { "application/json": { schema: ref("Error") } } },
        RateLimited: { description: "More than 600 calls per minute for this client", content: { "application/json": { schema: ref("Error") } } },
      },
      schemas: {
        Error: { type: "object", required: ["error", "message"], properties: { error: { type: "string", examples: ["FORBIDDEN"] }, message: { type: "string" }, details: {} } },
        Chain: { type: "string", enum: ["BESU", "CANTON"] },
        RequestType: { type: "string", enum: ["MINT", "ALLOCATE", "TRANSFER", "REDEEM"] },
        RequestStatus: { type: "string", enum: ["PENDING_APPROVAL", "REJECTED", "CANCELLED", "FUNDED", "SUBMITTED", "SETTLED", "FAILED"] },
        Check: { type: "object", required: ["id", "label", "ok"], properties: { id: { type: "string" }, label: { type: "string" }, ok: { type: "boolean" }, detail: { type: "string" } } },
        Request: {
          type: "object",
          required: ["id", "type", "chain", "amount", "status", "makerEmp", "createdAt", "checks", "history"],
          properties: {
            id: { type: "string" },
            type: ref("RequestType"),
            chain: ref("Chain"),
            fromWallet: { type: "string" },
            toWallet: { type: "string" },
            amount: { type: "integer", minimum: 1, description: "TWD" },
            memo: { type: "string" },
            status: ref("RequestStatus"),
            makerEmp: { type: "string" },
            makerName: { type: "string" },
            createdAt: { type: "string", format: "date-time" },
            checkerEmp: { type: "string" },
            checkerName: { type: "string" },
            decidedAt: { type: "string", format: "date-time" },
            rejectReason: { type: "string" },
            instructionId: { type: "string" },
            csiExpiry: { type: "integer", description: "Unix seconds" },
            signer: { type: "string" },
            chainRef: { type: "string", description: "Besu transaction hash or Canton updateId" },
            error: { type: "string" },
            checks: { type: "array", items: ref("Check") },
            history: { type: "array", items: { type: "object", required: ["ts", "status"], properties: { ts: { type: "string", format: "date-time" }, status: ref("RequestStatus"), note: { type: "string" } } } },
          },
        },
        Reconciliation: {
          type: "object",
          required: ["ok", "supply", "totalSupply", "liability", "diff", "checkedAt"],
          properties: {
            ok: { type: "boolean" },
            supply: { type: "object", additionalProperties: { type: "integer" } },
            totalSupply: { type: "integer" },
            liability: { type: "integer" },
            diff: { type: "integer" },
            checkedAt: { type: "string", format: "date-time" },
          },
        },
        JobRun: {
          type: "object",
          required: ["id", "job", "businessDate", "trigger", "status", "attempts", "startedAt"],
          properties: {
            id: { type: "string" },
            job: { type: "string" },
            businessDate: { type: "string", format: "date" },
            trigger: { type: "string", enum: ["SCHEDULE", "CONSOLE", "API"] },
            triggeredBy: { type: "string" },
            status: { type: "string", enum: ["RUNNING", "SUCCESS", "FAILED", "SKIPPED"] },
            attempts: { type: "integer" },
            startedAt: { type: "string", format: "date-time" },
            endedAt: { type: "string", format: "date-time" },
            durationMs: { type: "integer" },
            summary: { type: "string" },
            error: { type: "string" },
            data: { type: "object" },
          },
        },
        WebhookEvent: {
          type: "object",
          required: ["id", "type", "createdAt", "data", "audit"],
          properties: {
            id: { type: "string", description: "Event id = webhook-id header; stable across retries" },
            type: { type: "string", enum: [...WEBHOOK_EVENTS] },
            createdAt: { type: "string", format: "date-time" },
            data: {
              type: "object",
              required: ["result", "actor"],
              properties: {
                requestId: { type: "string", description: "Request id, batch job@date, or absent for system events" },
                chain: ref("Chain"),
                amount: { type: "integer" },
                chainRef: { type: "string" },
                result: { type: "string", enum: ["SUCCESS", "REFUSED", "REJECTED", "FAILED", "ALERT", "INFO"] },
                actor: { type: "string", description: "Employee id, SYSTEM, or api:<client>" },
                detail: { type: "string" },
              },
            },
            audit: { type: "object", required: ["seq", "hash"], description: "Audit-trail entry this event comes from", properties: { seq: { type: "integer" }, hash: { type: "string", pattern: "^[0-9a-f]{64}$" } } },
          },
        },
        WebhookSubscription: {
          type: "object",
          required: ["id", "url", "events"],
          properties: { id: { type: "string" }, url: { type: "string", format: "uri" }, events: { type: "array", items: { type: "string" } }, description: { type: "string" } },
        },
        Delivery: {
          type: "object",
          required: ["id", "eventId", "eventType", "subscriptionId", "status", "attempts", "createdAt"],
          properties: {
            id: { type: "string" },
            eventId: { type: "string" },
            eventType: { type: "string", enum: [...WEBHOOK_EVENTS] },
            subscriptionId: { type: "string" },
            status: { type: "string", enum: ["PENDING", "RETRYING", "DELIVERED", "DEAD"] },
            attempts: { type: "integer" },
            createdAt: { type: "string", format: "date-time" },
            lastAttemptAt: { type: "string", format: "date-time" },
            nextAttemptAt: { type: "string", format: "date-time" },
            deliveredAt: { type: "string", format: "date-time" },
            lastHttpStatus: { type: "integer" },
            lastError: { type: "string" },
          },
        },
      },
    },
  };
}
