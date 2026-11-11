/**
 * GitHub webhooks.
 *
 * Docs read 2026-11-11:
 *   https://docs.github.com/en/webhooks/webhook-events-and-payloads
 *     (headers X-GitHub-Event, X-GitHub-Delivery, X-Hub-Signature-256; the
 *     action lists for pull_request, issues, release, workflow_run and ping)
 *   https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
 *     (X-Hub-Signature-256 = "sha256=" + hex HMAC-SHA256 of the raw body)
 *   https://github.com/octokit/webhooks/tree/main/payload-examples/api.github.com
 *     (GitHub's own example payloads, used as test fixtures; the docs page
 *     itself does not print nested field paths in its text)
 *
 * Not verified against a live delivery: that a re-run keeps its run id and
 * bumps `run_attempt` (see `workflowRun`). The docs page's text does not
 * describe `run_attempt`; the octokit examples carry it.
 */

import { fromHex, hmac, timingSafeEqual, utf8 } from "../crypto";
import { at, bool, idOf, isRecord, nonEmpty, num, str } from "../json";
import { buildCard, buildPing, correlationId, joinParts, link, plain, clip, LIMITS, type PingBody } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured } from "./common";

const LINKS = { hosts: ["github.com"] } as const;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.GITHUB_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  const header = ctx.headers.get("x-hub-signature-256");
  if (header === null || !header.startsWith("sha256=")) {
    return "failed";
  }
  const provided = fromHex(header.slice("sha256=".length));
  if (provided === null || provided.byteLength !== 32) {
    return "failed";
  }
  const expected = await hmac("SHA-256", utf8(secret), ctx.rawBody);
  return timingSafeEqual(provided, expected) ? "verified" : "failed";
}

function translate({ headers, payload }: TranslateInput): Translation {
  const event = headers.get("x-github-event")?.trim();
  if (event === undefined || event === "") {
    return invalid("Missing X-GitHub-Event header.");
  }
  const deliveryId = headers.get("x-github-delivery");

  switch (event) {
    case "ping":
      return ignored("GitHub ping received; nothing to send.", 200);
    case "pull_request":
      return pullRequest(payload, deliveryId);
    case "issues":
      return issue(payload, deliveryId);
    case "release":
      return release(payload, deliveryId);
    case "workflow_run":
      return workflowRun(payload, deliveryId);
    default:
      return ignored(`Event ${label(event)} is not translated.`);
  }
}

// ---------------------------------------------------------------------------

function pullRequest(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (!["opened", "closed", "ready_for_review", "review_requested"].includes(action)) {
    return ignored(`pull_request action ${label(action)} is not translated.`);
  }
  const pr = at(payload, "pull_request");
  const number = num(pr, "number");
  const prTitle = str(pr, "title");
  const repo = nonEmpty(payload, "repository", "full_name");
  if (!isRecord(pr) || number === undefined || !Number.isInteger(number) || prTitle === undefined || repo === undefined) {
    return invalid("Missing pull_request.number, pull_request.title or repository.full_name.");
  }

  const author = nonEmpty(pr, "user", "login");
  let title: string;
  let detail: string;
  let state: string = action;
  switch (action) {
    case "opened":
      title = `PR #${number} opened`;
      detail = author === undefined ? "" : `by ${author}`;
      break;
    case "ready_for_review":
      title = `PR #${number} ready for review`;
      detail = author === undefined ? "" : `by ${author}`;
      break;
    case "review_requested": {
      const reviewer = nonEmpty(payload, "requested_reviewer", "login") ?? nonEmpty(payload, "requested_team", "name");
      title = `Review requested on PR #${number}`;
      detail = reviewer === undefined ? "" : `reviewer ${reviewer}`;
      state = `review_requested:${reviewer ?? ""}`;
      break;
    }
    default: {
      // "closed". Only a merge is interesting.
      if (bool(pr, "merged") !== true) {
        return ignored("Pull request was closed without merging.");
      }
      const mergedBy = nonEmpty(pr, "merged_by", "login") ?? nonEmpty(payload, "sender", "login");
      title = `PR #${number} merged`;
      detail = mergedBy === undefined ? "" : `by ${mergedBy}`;
      state = "merged";
    }
  }

  const object = `${repo}#${number}`;
  return accept(
    buildPing({
      title,
      message: joinParts([repo, prTitle, detail], LIMITS.message),
      correlationId: correlationId("github", "pr", object),
      link: link(at(pr, "html_url"), LINKS, "View PR"),
    }),
    { deliveryId, event: `pull_request.${action}`, objectId: object, state },
  );
}

function issue(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (action !== "opened" && action !== "closed") {
    return ignored(`issues action ${label(action)} is not translated.`);
  }
  const item = at(payload, "issue");
  const number = num(item, "number");
  const itemTitle = str(item, "title");
  const repo = nonEmpty(payload, "repository", "full_name");
  if (!isRecord(item) || number === undefined || !Number.isInteger(number) || itemTitle === undefined || repo === undefined) {
    return invalid("Missing issue.number, issue.title or repository.full_name.");
  }

  const author = nonEmpty(item, "user", "login");
  const object = `${repo}#${number}`;
  return accept(
    buildPing({
      title: `Issue #${number} ${action}`,
      message: joinParts([repo, itemTitle, action === "opened" && author !== undefined ? `by ${author}` : ""], LIMITS.message),
      correlationId: correlationId("github", "issue", object),
      link: link(at(item, "html_url"), LINKS, "View issue"),
    }),
    { deliveryId, event: `issues.${action}`, objectId: object, state: action },
  );
}

function release(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (action !== "published") {
    return ignored(`release action ${label(action)} is not translated.`);
  }
  const rel = at(payload, "release");
  const tag = nonEmpty(rel, "tag_name");
  const repo = nonEmpty(payload, "repository", "full_name");
  if (!isRecord(rel) || tag === undefined || repo === undefined) {
    return invalid("Missing release.tag_name or repository.full_name.");
  }

  const name = nonEmpty(rel, "name");
  const prefix = bool(rel, "prerelease") === true ? "Pre-release" : "Released";
  const object = `${repo}:${tag}`;
  return accept(
    buildPing({
      title: `${prefix} ${tag}`,
      message: joinParts([repo, name !== undefined && plain(name) !== plain(tag) ? name : ""], LIMITS.message),
      correlationId: correlationId("github", "release", object),
      link: link(at(rel, "html_url"), LINKS, "View release"),
    }),
    { deliveryId, event: "release.published", objectId: object, state: "published" },
  );
}

// ---------------------------------------------------------------------------

interface Outcome {
  state: "done" | "failed";
  text: string;
  urgent: boolean;
}

/** How a finished run ends: the card state, its wording, and whether it is a failure. */
const CONCLUSIONS = new Map<string, Outcome>([
  ["success", { state: "done", text: "Passed", urgent: false }],
  ["neutral", { state: "done", text: "Finished (neutral)", urgent: false }],
  ["skipped", { state: "done", text: "Skipped", urgent: false }],
  ["failure", { state: "failed", text: "Failed", urgent: true }],
  ["timed_out", { state: "failed", text: "Timed out", urgent: true }],
  ["startup_failure", { state: "failed", text: "Failed to start", urgent: true }],
  ["cancelled", { state: "failed", text: "Cancelled", urgent: false }],
  ["stale", { state: "failed", text: "Stale", urgent: false }],
]);

function workflowRun(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (!["requested", "in_progress", "completed"].includes(action)) {
    return ignored(`workflow_run action ${label(action)} is not translated.`);
  }
  const run = at(payload, "workflow_run");
  const id = idOf(run, "id");
  const status = str(run, "status");
  const repo = nonEmpty(payload, "repository", "full_name");
  if (!isRecord(run) || id === undefined || status === undefined || repo === undefined) {
    return invalid("Missing workflow_run.id, workflow_run.status or repository.full_name.");
  }

  const conclusion = str(run, "conclusion");
  const attempt = num(run, "run_attempt");
  const name = nonEmpty(run, "name") ?? nonEmpty(payload, "workflow", "name") ?? "Workflow";
  const runNumber = num(run, "run_number");
  const branch = nonEmpty(run, "head_branch");

  let state: "running" | "done" | "failed";
  let text: string;
  let urgent = false;
  if (status === "completed") {
    const outcome = conclusion === undefined ? undefined : CONCLUSIONS.get(conclusion);
    if (outcome === undefined) {
      return ignored(
        conclusion === "action_required"
          ? "Workflow run is waiting for approval."
          : `Workflow run conclusion ${label(conclusion)} is not translated.`,
      );
    }
    ({ state, text, urgent } = outcome);
  } else if (status === "in_progress" || action === "in_progress") {
    state = "running";
    text = "Running";
  } else {
    state = "running";
    text = "Queued";
  }

  const suffix = runNumber === undefined ? "" : ` #${runNumber}`;
  const title = `${clip(plain(name), Math.max(1, LIMITS.title - suffix.length))}${suffix}`;
  const rerun = attempt !== undefined && attempt > 1;
  const card: PingBody = buildCard({
    title,
    state,
    message: joinParts([text, repo, branch, rerun ? `attempt ${attempt}` : ""], LIMITS.message),
    // A re-run keeps the run id and bumps run_attempt. It gets its own card,
    // because a card that already ended cannot be started again.
    correlationId: rerun ? correlationId("github", "run", id, attempt) : correlationId("github", "run", id),
    urgent,
    link: link(at(run, "html_url"), LINKS, "View run"),
  });
  return accept(card, {
    deliveryId,
    event: `workflow_run.${action}`,
    objectId: `${id}:${attempt ?? 1}`,
    state: `${status}:${conclusion ?? ""}`,
  });
}

export const github: Provider = {
  id: "github",
  displayName: "GitHub",
  verify,
  translate,
};
