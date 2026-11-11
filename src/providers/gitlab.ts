/**
 * GitLab webhooks (GitLab.com and self-managed).
 *
 * Docs read 2026-11-11, from the markdown source of GitLab's own documentation:
 *   https://docs.gitlab.com/user/project/integrations/webhooks/
 *     (delivery headers; the secret token, which is sent as plain text in
 *     X-Gitlab-Token; the signing token, which follows Standard Webhooks:
 *     webhook-id, webhook-timestamp and webhook-signature "v1,{base64}", signed
 *     over "{id}.{timestamp}.{body}" with the base64-decoded key after the
 *     "whsec_" prefix)
 *   https://docs.gitlab.com/user/project/integrations/webhook_events/
 *     (Pipeline, Merge request and Deployment event payloads, used as fixtures)
 *   https://docs.gitlab.com/api/pipelines/ (pipeline status values)
 *
 * Standard Webhooks: https://github.com/standard-webhooks/standard-webhooks
 *   (the spec GitLab says it follows; the timestamp tolerance below is its
 *   usual five minutes, because GitLab's page gives no number)
 */

import { concat, fromBase64, hmac, secretsEqual, timingSafeEqual, toBase64, utf8 } from "../crypto";
import { at, idOf, isRecord, nonEmpty, num, str, type JsonObject } from "../json";
import {
  buildCard,
  buildPing,
  correlationId,
  formatDuration,
  joinParts,
  link,
  LIMITS,
  text,
  type LinkPolicy,
  type LiveState,
} from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured } from "./common";

/** Self-managed instances live on any host, so any https link is accepted. */
const LINKS: LinkPolicy = { anyHttps: true };

/** Standard Webhooks timestamp tolerance, in seconds. */
export const TIMESTAMP_TOLERANCE_SECONDS = 300;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secretToken = configured(ctx.env.GITLAB_WEBHOOK_SECRET);
  const signingToken = configured(ctx.env.GITLAB_WEBHOOK_SIGNING_TOKEN);
  if (secretToken === undefined && signingToken === undefined) {
    return "not_configured";
  }
  // Every configured scheme has to pass.
  if (secretToken !== undefined) {
    const header = ctx.headers.get("x-gitlab-token");
    if (header === null || !(await secretsEqual(header, secretToken))) {
      return "failed";
    }
  }
  if (signingToken !== undefined && !(await signatureValid(ctx, signingToken))) {
    return "failed";
  }
  return "verified";
}

async function signatureValid(ctx: RequestContext, signingToken: string): Promise<boolean> {
  const key = fromBase64(signingToken.startsWith("whsec_") ? signingToken.slice("whsec_".length) : signingToken);
  if (key === null || key.byteLength === 0) {
    // A configured token that cannot be decoded must not switch checking off.
    return false;
  }
  const id = ctx.headers.get("webhook-id");
  const timestamp = ctx.headers.get("webhook-timestamp");
  const signatures = ctx.headers.get("webhook-signature");
  if (id === null || id === "" || timestamp === null || signatures === null) {
    return false;
  }
  if (!/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(ctx.nowMs / 1000 - Number(timestamp)) > TIMESTAMP_TOLERANCE_SECONDS) {
    return false;
  }

  const digest = await hmac("SHA-256", key, concat(utf8(`${id}.${timestamp}.`), ctx.rawBody));
  const expected = utf8(`v1,${toBase64(digest)}`);
  // The header may list several signatures. Compare them all, so the time
  // taken does not depend on which one matches.
  let matched = false;
  for (const candidate of signatures.split(" ")) {
    if (candidate !== "" && timingSafeEqual(utf8(candidate), expected)) {
      matched = true;
    }
  }
  return matched;
}

const HEADER_KINDS = new Map([
  ["Pipeline Hook", "pipeline"],
  ["Merge Request Hook", "merge_request"],
  ["Deployment Hook", "deployment"],
]);

function translate({ headers, payload }: TranslateInput): Translation {
  const header = headers.get("x-gitlab-event")?.trim();
  const kind = (header === undefined ? undefined : HEADER_KINDS.get(header)) ?? str(payload, "object_kind");
  if (kind === undefined) {
    return invalid("Missing X-Gitlab-Event header or object_kind.");
  }
  // `webhook-id` and the older `Idempotency-Key` carry the same value, and it
  // stays the same across retries of one delivery.
  const deliveryId = headers.get("webhook-id") ?? headers.get("idempotency-key");

  switch (kind) {
    case "pipeline":
      return pipeline(payload, deliveryId);
    case "merge_request":
      return mergeRequest(payload, deliveryId);
    case "deployment":
      return deployment(payload, deliveryId);
    default:
      return ignored(`Event ${label(header ?? kind)} is not translated.`);
  }
}

/** The project's full path, falling back to its name. */
function projectPath(payload: JsonObject): string | undefined {
  return nonEmpty(payload, "project", "path_with_namespace") ?? nonEmpty(payload, "project", "name");
}

interface Phase {
  state: LiveState;
  text: string;
  urgent?: boolean;
  terminal?: boolean;
}

/** Pipeline statuses: https://docs.gitlab.com/api/pipelines/ */
const PIPELINE_PHASES = new Map<string, Phase>([
  ["created", { state: "running", text: "Pending" }],
  ["waiting_for_resource", { state: "running", text: "Pending" }],
  ["preparing", { state: "running", text: "Pending" }],
  ["waiting_for_callback", { state: "running", text: "Pending" }],
  ["pending", { state: "running", text: "Pending" }],
  ["running", { state: "running", text: "Running" }],
  ["success", { state: "done", text: "Passed", terminal: true }],
  ["failed", { state: "failed", text: "Failed", urgent: true, terminal: true }],
  ["canceled", { state: "failed", text: "Canceled", terminal: true }],
]);

function pipeline(payload: JsonObject, deliveryId: string | null): Translation {
  const attrs = at(payload, "object_attributes");
  const id = idOf(attrs, "id");
  const status = str(attrs, "status");
  if (!isRecord(attrs) || id === undefined || status === undefined) {
    return invalid("Missing object_attributes.id or object_attributes.status.");
  }
  const phase = PIPELINE_PHASES.get(status);
  if (phase === undefined) {
    return ignored(`Pipeline status ${label(status)} is not translated.`);
  }

  const project = projectPath(payload);
  const webUrl = nonEmpty(payload, "project", "web_url");
  const url = nonEmpty(attrs, "url") ?? (webUrl === undefined ? undefined : `${webUrl.replace(/\/+$/, "")}/-/pipelines/${id}`);

  return accept(
    buildCard({
      title: `Pipeline #${id}`,
      state: phase.state,
      message: joinParts(
        [phase.text, project, str(attrs, "ref"), phase.terminal === true ? formatDuration(num(attrs, "duration")) : ""],
        LIMITS.message,
      ),
      correlationId: correlationId("gitlab", "pipeline", id),
      urgent: phase.urgent === true,
      link: link(url, LINKS, "View pipeline"),
    }),
    { deliveryId, event: "pipeline", objectId: id, state: status },
  );
}

function mergeRequest(payload: JsonObject, deliveryId: string | null): Translation {
  const attrs = at(payload, "object_attributes");
  const action = str(attrs, "action");
  if (!isRecord(attrs) || action === undefined) {
    return invalid("Missing object_attributes.action.");
  }
  if (action !== "open" && action !== "merge") {
    return ignored(`merge_request action ${label(action)} is not translated.`);
  }
  const iid = idOf(attrs, "iid");
  const mrTitle = str(attrs, "title");
  const project = projectPath(payload);
  if (iid === undefined || mrTitle === undefined || project === undefined) {
    return invalid("Missing object_attributes.iid, object_attributes.title or project.path_with_namespace.");
  }

  const user = nonEmpty(payload, "user", "name") ?? nonEmpty(payload, "user", "username");
  const object = `${project}!${iid}`;
  return accept(
    buildPing({
      title: `MR !${iid} ${action === "open" ? "opened" : "merged"}`,
      message: joinParts([project, mrTitle, user === undefined ? "" : `by ${user}`], LIMITS.message),
      correlationId: correlationId("gitlab", "mr", object),
      link: link(at(attrs, "url"), LINKS, "View MR"),
    }),
    { deliveryId, event: `merge_request.${action}`, objectId: object, state: action },
  );
}

/** Deployment statuses: https://docs.gitlab.com/user/project/integrations/webhook_events/#deployment-events */
const DEPLOYMENT_PHASES = new Map<string, Phase>([
  ["running", { state: "running", text: "Deploying" }],
  ["success", { state: "done", text: "Deployed" }],
  ["failed", { state: "failed", text: "Failed", urgent: true }],
  ["canceled", { state: "failed", text: "Canceled" }],
]);

function deployment(payload: JsonObject, deliveryId: string | null): Translation {
  const id = idOf(payload, "deployment_id");
  const status = str(payload, "status");
  const environment = nonEmpty(payload, "environment");
  if (id === undefined || status === undefined || environment === undefined) {
    return invalid("Missing deployment_id, status or environment.");
  }
  const phase = DEPLOYMENT_PHASES.get(status);
  if (phase === undefined) {
    return ignored(`Deployment status ${label(status)} is not translated.`);
  }

  return accept(
    buildCard({
      title: text(`Deploy: ${environment}`, LIMITS.title),
      state: phase.state,
      message: joinParts(
        [phase.text, projectPath(payload), str(payload, "short_sha"), str(payload, "commit_title")],
        LIMITS.message,
      ),
      correlationId: correlationId("gitlab", "deployment", id),
      urgent: phase.urgent === true,
      link: link(at(payload, "deployable_url"), LINKS, "View job") ?? link(at(payload, "commit_url"), LINKS, "View commit"),
    }),
    { deliveryId, event: "deployment", objectId: id, state: status },
  );
}

export const gitlab: Provider = {
  id: "gitlab",
  displayName: "GitLab",
  verify,
  translate,
};
