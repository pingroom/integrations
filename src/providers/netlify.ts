/**
 * Netlify deploy notifications (outgoing webhook).
 *
 * Docs read 2026-11-11:
 *   https://docs.netlify.com/deploy/deploy-notifications/
 *     (the request body is "a JSON representation of the object relevant to
 *     the event"; with a JWS secret token Netlify sends a JSON Web Signature in
 *     X-Webhook-Signature whose data section holds `iss` = "netlify" and
 *     `sha256`, the hex SHA-256 of the body; the page's examples verify HS256)
 *   https://open-api.netlify.com/swagger.json (the `deploy` object's fields:
 *     id, name, state, branch, context, title, error_message, admin_url,
 *     deploy_ssl_url, ssl_url)
 *
 * NOT VERIFIED: Netlify publishes no example payload and no list of `state`
 * values, and the page does not document an event-name header. The mapping
 * below (building, ready, error) is the documented event wording ("deploy
 * started / succeeded / failed") applied to the deploy object's `state`, and
 * the deploy-page URL pattern `{admin_url}/deploys/{id}` is inferred. The
 * fixtures are built from the deploy object schema.
 */

import { fromBase64Url, hmac, sha256Hex, timingSafeEqual, utf8 } from "../crypto";
import { at, idOf, isRecord, nonEmpty, str } from "../json";
import { buildCard, correlationId, joinParts, link, LIMITS, text, type LiveState } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured } from "./common";

const LINKS = { hosts: ["netlify.app", "netlify.com"] } as const;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.NETLIFY_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  return (await jwsValid(ctx, secret)) ? "verified" : "failed";
}

function decodeJsonPart(part: string): unknown {
  const bytes = fromBase64Url(part);
  if (bytes === null) {
    return undefined;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/** HS256 JWS check, then the `iss` and `sha256` claims. Anything unexpected fails. */
async function jwsValid(ctx: RequestContext, secret: string): Promise<boolean> {
  const token = ctx.headers.get("x-webhook-signature");
  if (token === null) {
    return false;
  }
  const parts = token.trim().split(".");
  const [encodedHeader, encodedClaims, encodedSignature] = parts;
  if (parts.length !== 3 || !encodedHeader || !encodedClaims || !encodedSignature) {
    return false;
  }

  // Only HS256, exactly. Never "none", never another algorithm.
  const header = decodeJsonPart(encodedHeader);
  if (!isRecord(header) || header["alg"] !== "HS256") {
    return false;
  }
  const signature = fromBase64Url(encodedSignature);
  if (signature === null) {
    return false;
  }
  const expected = await hmac("SHA-256", utf8(secret), utf8(`${encodedHeader}.${encodedClaims}`));
  if (!timingSafeEqual(signature, expected)) {
    return false;
  }

  const claims = decodeJsonPart(encodedClaims);
  if (!isRecord(claims) || claims["iss"] !== "netlify") {
    return false;
  }
  const exp = claims["exp"];
  if (exp !== undefined && (typeof exp !== "number" || ctx.nowMs / 1000 >= exp)) {
    return false;
  }
  const claimed = claims["sha256"];
  if (typeof claimed !== "string") {
    return false;
  }
  const actual = await sha256Hex(ctx.rawBody);
  return timingSafeEqual(utf8(claimed.toLowerCase()), utf8(actual));
}

interface Phase {
  state: LiveState;
  text: string;
  urgent?: boolean;
}

const PHASES = new Map<string, Phase>([
  ["building", { state: "running", text: "Building" }],
  ["ready", { state: "done", text: "Succeeded" }],
  ["error", { state: "failed", text: "Failed", urgent: true }],
]);

function translate({ payload }: TranslateInput): Translation {
  const id = idOf(payload, "id");
  const state = str(payload, "state");
  if (id === undefined || state === undefined) {
    return invalid("Missing id or state.");
  }
  const phase = PHASES.get(state);
  if (phase === undefined) {
    return ignored(`Deploy state ${label(state)} is not translated.`);
  }

  const name = nonEmpty(payload, "name") ?? "Netlify";
  // For a failure the error is the useful part; otherwise the commit or PR title.
  const detail = phase.state === "failed" ? (nonEmpty(payload, "error_message") ?? str(payload, "title")) : str(payload, "title");
  const published = link(at(payload, "deploy_ssl_url"), LINKS, "View deploy");
  return accept(
    buildCard({
      title: text(`Deploy: ${name}`, LIMITS.title),
      state: phase.state,
      message: joinParts([phase.text, str(payload, "branch"), str(payload, "context"), detail], LIMITS.message),
      correlationId: correlationId("netlify", "deploy", id),
      urgent: phase.urgent === true,
      link: (phase.state === "done" ? published : undefined) ?? link(adminDeployUrl(payload, id), LINKS, "View deploy"),
    }),
    // Netlify documents no delivery id, so the key is a hash of what happened.
    { deliveryId: null, event: "deploy", objectId: id, state },
  );
}

/** `{admin_url}/deploys/{id}`: the deploy's page in the Netlify app (pattern inferred, see above). */
function adminDeployUrl(payload: Record<string, unknown>, id: string): string | undefined {
  const admin = nonEmpty(payload, "admin_url");
  return admin === undefined ? undefined : `${admin.replace(/\/+$/, "")}/deploys/${encodeURIComponent(id)}`;
}

export const netlify: Provider = {
  id: "netlify",
  displayName: "Netlify",
  verify,
  translate,
};
