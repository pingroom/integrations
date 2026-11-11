/**
 * Vercel webhooks (account webhooks and integration webhooks, current format).
 *
 * Docs read 2026-11-11:
 *   https://vercel.com/docs/webhooks
 *     (setup; payload envelope { id, type, createdAt, payload, region })
 *   https://vercel.com/docs/webhooks/webhooks-api
 *     (deployment.created / succeeded / error / canceled field tables;
 *     "Securing webhooks": x-vercel-signature is the hex HMAC-SHA1 of the raw
 *     body under the webhook secret)
 *   https://vercel.com/docs/headers/request-headers#x-vercel-signature
 *
 * Vercel publishes field tables but no example JSON, so the test fixtures are
 * built from those tables. The legacy payload format (types such as
 * "deployment" and "deployment-ready") is not translated.
 */

import { at, idOf, isRecord, nonEmpty, str } from "../json";
import { buildCard, joinParts, correlationId, link, LIMITS, text } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured, hexHmacMatches, verdict } from "./common";

const LINKS = { hosts: ["vercel.com"] } as const;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.VERCEL_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  return verdict(await hexHmacMatches("SHA-1", secret, ctx.rawBody, ctx.headers.get("x-vercel-signature")));
}

interface Phase {
  state: "running" | "done" | "failed";
  text: string;
  urgent?: boolean;
}

const PHASES = new Map<string, Phase>([
  ["deployment.created", { state: "running", text: "Deployment started" }],
  ["deployment.succeeded", { state: "done", text: "Deployed" }],
  ["deployment.error", { state: "failed", text: "Deployment failed", urgent: true }],
  ["deployment.canceled", { state: "failed", text: "Deployment canceled" }],
]);

function translate({ payload }: TranslateInput): Translation {
  const type = str(payload, "type");
  if (type === undefined) {
    return invalid("Missing type.");
  }
  const phase = PHASES.get(type);
  if (phase === undefined) {
    return ignored(`Event ${label(type)} is not translated.`);
  }

  const body = at(payload, "payload");
  const id = idOf(body, "deployment", "id");
  if (!isRecord(body) || id === undefined) {
    return invalid("Missing payload.deployment.id.");
  }

  const name = nonEmpty(body, "deployment", "name") ?? "Vercel";
  return accept(
    buildCard({
      title: text(`Deploy: ${name}`, LIMITS.title),
      state: phase.state,
      message: joinParts([phase.text, str(body, "target")], LIMITS.message),
      correlationId: correlationId("vercel", "deployment", id),
      urgent: phase.urgent === true,
      link: link(at(body, "links", "deployment"), LINKS, "View deployment"),
    }),
    // The envelope's own `id` is the delivery id.
    { deliveryId: str(payload, "id"), event: type, objectId: id, state: type },
  );
}

export const vercel: Provider = {
  id: "vercel",
  displayName: "Vercel",
  verify,
  translate,
};
