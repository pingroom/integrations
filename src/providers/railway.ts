/**
 * Railway project webhooks.
 *
 * Docs read 2026-11-11:
 *   https://docs.railway.com/observability/webhooks
 *     (example payload { type, details, resource, severity, timestamp };
 *     "Webhook payloads are not cryptographically signed": the page tells you
 *     to add a custom header with a secret value and reject requests without
 *     it; delivery is best-effort, unordered, 30 s timeout)
 *   https://docs.railway.com/guides/alerts-crashes-failed-deploys
 *     (the `type` field names the event, for example "Deployment.failed", and
 *     "Failed" and "Crashed" are the alert-worthy states)
 *   https://docs.railway.com/deployments/reference (deployment states)
 *
 * NOT VERIFIED: the pages show only the type "Deployment.failed". The other
 * type strings below are the deployment state names the docs list, applied to
 * the same "Deployment.<state>" pattern. The first page's example also pairs
 * "Deployment.failed" with `details.status` "SUCCESS", so only the type's
 * suffix is read and `details.status` is ignored.
 */

import { secretsEqual } from "../crypto";
import { at, idOf, nonEmpty, str } from "../json";
import { buildCard, correlationId, joinParts, LIMITS, text, type LiveState } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured, verdict } from "./common";

/** Railway does not sign. The optional check is a shared secret in a custom header. */
export const SECRET_HEADER = "x-webhook-secret";

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.RAILWAY_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  const header = ctx.headers.get(SECRET_HEADER);
  return verdict(header !== null && (await secretsEqual(header, secret)));
}

interface Phase {
  state: LiveState;
  text: string;
  urgent?: boolean;
  /** Ends on its own card, because the deployment's own card may already be over. */
  ownCard?: string;
}

const PHASES = new Map<string, Phase>([
  ["initializing", { state: "running", text: "Queued" }],
  ["queued", { state: "running", text: "Queued" }],
  ["waiting", { state: "running", text: "Queued" }],
  ["building", { state: "running", text: "Building" }],
  ["deploying", { state: "running", text: "Deploying" }],
  ["success", { state: "done", text: "Deployed" }],
  ["succeeded", { state: "done", text: "Deployed" }],
  ["deployed", { state: "done", text: "Deployed" }],
  ["active", { state: "done", text: "Deployed" }],
  ["failed", { state: "failed", text: "Failed", urgent: true }],
  // A crash happens to a deployment that was already live, after its card
  // ended. A second terminal ping on an ended card is a no-op, so a crash gets
  // its own card.
  ["crashed", { state: "failed", text: "Crashed", urgent: true, ownCard: "crashed" }],
]);

function translate({ payload }: TranslateInput): Translation {
  const type = str(payload, "type");
  if (type === undefined) {
    return invalid("Missing type.");
  }
  if (!type.startsWith("Deployment.")) {
    return ignored(`Event ${label(type)} is not translated.`);
  }

  const token = type.slice("Deployment.".length).toLowerCase();
  const phase = PHASES.get(token);
  if (phase === undefined) {
    return ignored(`Event ${label(type)} is not translated.`);
  }

  const id = idOf(payload, "resource", "deployment", "id") ?? idOf(payload, "details", "id");
  if (id === undefined) {
    return invalid("Missing resource.deployment.id or details.id.");
  }

  const service = nonEmpty(payload, "resource", "service", "name");
  const project = nonEmpty(payload, "resource", "project", "name");
  const environment = nonEmpty(payload, "resource", "environment", "name");
  const cardId = phase.ownCard === undefined ? correlationId("railway", "deployment", id) : correlationId("railway", "deployment", id, phase.ownCard);
  return accept(
    buildCard({
      title: text(`Deploy: ${service ?? project ?? "Railway"}`, LIMITS.title),
      state: phase.state,
      message: joinParts(
        [phase.text, environment, project, str(at(payload, "details"), "branch"), str(at(payload, "details"), "commitMessage")],
        LIMITS.message,
      ),
      correlationId: cardId,
      urgent: phase.urgent === true,
    }),
    // Railway documents no delivery id, so the key is a hash of what happened.
    { deliveryId: null, event: type, objectId: id, state: token },
  );
}

export const railway: Provider = {
  id: "railway",
  displayName: "Railway",
  verify,
  translate,
};
