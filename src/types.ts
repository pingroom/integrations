import type { JsonObject } from "./json";
import type { IdempotencySource, PingBody } from "./ping";

/** Worker environment. Every value is optional. */
export interface Env {
  /** The only origin this Worker calls. Defaults to https://api.pingroom.io. */
  PINGROOM_API_BASE?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** GitLab secret token: compared with the X-Gitlab-Token header. */
  GITLAB_WEBHOOK_SECRET?: string;
  /** GitLab signing token (`whsec_...`): checked against `webhook-signature`. */
  GITLAB_WEBHOOK_SIGNING_TOKEN?: string;
  VERCEL_WEBHOOK_SECRET?: string;
  /** Netlify JWS secret token. */
  NETLIFY_WEBHOOK_SECRET?: string;
  /** Value of the `X-Webhook-Secret` custom header set on the Railway webhook. */
  RAILWAY_WEBHOOK_SECRET?: string;
  CIRCLECI_WEBHOOK_SECRET?: string;
  /** The Sentry integration's Client Secret. */
  SENTRY_WEBHOOK_SECRET?: string;
  LINEAR_WEBHOOK_SECRET?: string;
}

/** Outcome of a signature check. */
export type Verification =
  /** No secret is configured for this provider; the URL secret is the only auth. */
  | "not_configured"
  | "verified"
  | "failed";

export interface RequestContext {
  headers: Headers;
  /** The request body exactly as received. */
  rawBody: Uint8Array;
  env: Env;
  /** Current time in milliseconds since the epoch. */
  nowMs: number;
}

export interface TranslateInput {
  headers: Headers;
  payload: JsonObject;
}

export type Translation =
  /** Forward this body to PingRoom. */
  | { kind: "ping"; ping: PingBody; idempotency: IdempotencySource }
  /** Understood, but nothing to send. Answered 202 (or `status`) and not forwarded. */
  | { kind: "ignored"; reason: string; status: 200 | 202 }
  /** A field the event needs is missing or has the wrong type. Answered 400. */
  | { kind: "invalid"; message: string };

export interface Provider {
  /** The path segment: `/{id}/{roomCode}/{secret}`. */
  readonly id: string;
  readonly displayName: string;
  /**
   * Check the provider's own signature over the raw body, using the secret
   * configured in `env` (if any). Must be constant-time and must fail closed:
   * a configured secret that cannot be used is a failure, not a skip.
   */
  verify(ctx: RequestContext): Promise<Verification>;
  /** Turn a parsed, authenticated delivery into a Ping, or say why not. */
  translate(input: TranslateInput): Translation;
}
