/**
 * PingRoom Integrations Worker
 *
 *   POST /{provider}/{roomCode}/{secret}
 *
 * Receives a webhook from GitHub, GitLab, Vercel, Netlify, Railway, CircleCI,
 * Sentry or Linear, turns it into a short readable PingRoom Ping (or a live
 * progress card), and POSTs that to the room's incoming webhook at
 * `{PINGROOM_API_BASE}/api/webhooks/{roomCode}/{secret}`.
 *
 * Stateless: nothing is stored, nothing is logged, and no request field can
 * change where the Worker sends data. The room code and secret in the path are
 * the caller's existing PingRoom webhook credentials; they are passed through
 * and never written anywhere.
 */

import { MAX_BODY_BYTES, readBody } from "./body";
import { forward, resolveApiBase, ROOM_CODE_PATTERN, SECRET_PATTERN } from "./forward";
import { isRecord } from "./json";
import { idempotencyKey } from "./ping";
import { getProvider } from "./providers";
import { errorResponse, jsonResponse } from "./respond";
import type { Env } from "./types";
import { VERSION } from "./version";

// A Worker's entry module may export only its handler (and types). Anything
// else, a constant included, stops workerd from starting, so shared constants
// live in other modules.
export type { Env } from "./types";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(request, env);
    } catch {
      // Never echo the error: it could carry request data.
      return errorResponse(500, "internal_error", "Unexpected error.");
    }
  },
};

async function handle(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  if (pathname === "/" || pathname === "/healthz") {
    if (method === "GET" || method === "HEAD") {
      return jsonResponse({ ok: true, service: "pingroom-integrations", version: VERSION }, 200);
    }
    return errorResponse(405, "method_not_allowed", "Use GET.", { Allow: "GET, HEAD" });
  }

  // "/{provider}/{roomCode}/{secret}". No decoding: a percent sign never
  // matches the credential patterns below.
  const segments = pathname.split("/").slice(1);
  const provider = getProvider(segments[0] ?? "");
  if (provider === undefined) {
    return errorResponse(404, "unknown_provider", "Unknown provider.");
  }
  if (segments.length !== 3) {
    return errorResponse(404, "not_found", "Expected /{provider}/{roomCode}/{secret}.");
  }
  if (method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST.", { Allow: "POST" });
  }

  const roomCode = segments[1] ?? "";
  const secret = segments[2] ?? "";
  if (!ROOM_CODE_PATTERN.test(roomCode) || !SECRET_PATTERN.test(secret)) {
    return errorResponse(400, "invalid_path", "Room code or secret is not in the expected format.");
  }

  const base = resolveApiBase(env);
  if (base === null) {
    return errorResponse(500, "misconfigured", "PINGROOM_API_BASE is not a usable origin.");
  }

  const body = await readBody(request, MAX_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }

  // Signature first, on the raw bytes, before anything is parsed.
  const verification = await provider.verify({
    headers: request.headers,
    rawBody: body.bytes,
    env,
    nowMs: Date.now(),
  });
  if (verification === "failed") {
    return errorResponse(401, "invalid_signature", "The webhook signature is missing or does not match.");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
  } catch {
    return errorResponse(
      400,
      "invalid_json",
      "The request body is not valid JSON. Set the webhook content type to application/json.",
    );
  }
  if (!isRecord(payload)) {
    return errorResponse(400, "invalid_json", "The request body must be a JSON object.");
  }

  const result = provider.translate({ headers: request.headers, payload });
  if (result.kind === "ignored") {
    return jsonResponse({ ignored: true, reason: result.reason }, result.status);
  }
  if (result.kind === "invalid") {
    return errorResponse(400, "invalid_payload", result.message);
  }

  return forward({
    base,
    roomCode,
    secret,
    body: result.ping,
    idempotencyKey: await idempotencyKey(provider.id, result.idempotency),
  });
}
