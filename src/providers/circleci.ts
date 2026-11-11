/**
 * CircleCI outbound webhooks.
 *
 * Docs read 2026-11-11:
 *   https://circleci.com/docs/guides/integration/outbound-webhooks/
 *     (headers circleci-event-type and circleci-signature; the header is a
 *     comma-separated list of versioned signatures, "v1=<hex>,v2=...";
 *     "currently, the latest (and only) signature version is v1. Only check
 *     the latest signature type to prevent downgrade attacks"; v1 is the
 *     hex HMAC-SHA256 of the request body under the secret token; the page
 *     lists three example body/secret/signature triples; duplicate events are
 *     identified by the payload's `id`)
 *   https://circleci.com/docs/reference/outbound-webhooks-reference/
 *     (workflow-completed and job-completed sample payloads, used as fixtures)
 *
 * NOT VERIFIED: the reference does not list the possible `status` values of a
 * workflow or job. The sets below are the ones CircleCI's API reports.
 */

import { at, idOf, isRecord, nonEmpty, str } from "../json";
import { buildPing, correlationId, joinParts, link, LIMITS } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured, hexHmacMatches, verdict } from "./common";

const LINKS = { hosts: ["circleci.com"] } as const;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.CIRCLECI_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  const header = ctx.headers.get("circleci-signature");
  if (header === null) {
    return "failed";
  }
  // Only v1, the latest version. A header without a v1 entry fails.
  let v1: string | undefined;
  for (const entry of header.split(",")) {
    const separator = entry.indexOf("=");
    if (separator > 0 && entry.slice(0, separator).trim() === "v1" && v1 === undefined) {
      v1 = entry.slice(separator + 1).trim();
    }
  }
  return verdict(await hexHmacMatches("SHA-256", secret, ctx.rawBody, v1));
}

type Ending = { word: "passed" | "failed" | "canceled"; urgent: boolean };

const PASSED = new Set(["success"]);
const FAILED = new Set(["failed", "error", "infrastructure_fail", "timedout", "terminated-unknown"]);
const CANCELED = new Set(["canceled", "cancelled"]);

function endingOf(status: string): Ending | undefined {
  if (PASSED.has(status)) {
    return { word: "passed", urgent: false };
  }
  if (FAILED.has(status)) {
    return { word: "failed", urgent: true };
  }
  if (CANCELED.has(status)) {
    return { word: "canceled", urgent: false };
  }
  return undefined;
}

function branchOf(pipeline: unknown): string | undefined {
  return (
    nonEmpty(pipeline, "vcs", "branch") ??
    nonEmpty(pipeline, "trigger_parameters", "git", "branch") ??
    (nonEmpty(pipeline, "vcs", "tag") === undefined ? undefined : `tag ${nonEmpty(pipeline, "vcs", "tag")}`)
  );
}

function translate({ headers, payload }: TranslateInput): Translation {
  const type = str(payload, "type") ?? headers.get("circleci-event-type")?.trim();
  if (type === undefined || type === "") {
    return invalid("Missing type.");
  }
  if (type !== "workflow-completed" && type !== "job-completed") {
    return ignored(`Event ${label(type)} is not translated.`);
  }

  const isJob = type === "job-completed";
  const subject = at(payload, isJob ? "job" : "workflow");
  const id = idOf(subject, "id");
  const status = str(subject, "status");
  if (!isRecord(subject) || id === undefined || status === undefined) {
    return invalid(isJob ? "Missing job.id or job.status." : "Missing workflow.id or workflow.status.");
  }
  const ending = endingOf(status);
  if (ending === undefined) {
    return ignored(`${isJob ? "Job" : "Workflow"} status ${label(status)} is not translated.`);
  }

  const noun = isJob ? "Job" : "Workflow";
  const workflowName = nonEmpty(payload, "workflow", "name");
  const jobName = nonEmpty(payload, "job", "name");
  const what = isJob && workflowName !== undefined && jobName !== undefined ? `${workflowName} / ${jobName}` : (jobName ?? workflowName);
  return accept(
    buildPing({
      title: `${noun} ${ending.word}`,
      message: joinParts(
        [nonEmpty(payload, "project", "name"), isJob ? what : workflowName, branchOf(at(payload, "pipeline"))],
        LIMITS.message,
      ),
      correlationId: correlationId("circleci", isJob ? "job" : "workflow", id),
      urgent: ending.urgent,
      link: link(at(payload, "workflow", "url"), LINKS, "View workflow"),
    }),
    // The payload's own `id` identifies the event, for de-duplication.
    { deliveryId: str(payload, "id"), event: type, objectId: id, state: status },
  );
}

export const circleci: Provider = {
  id: "circleci",
  displayName: "CircleCI",
  verify,
  translate,
};
