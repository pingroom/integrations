/**
 * Sentry integration-platform webhooks (an Internal Integration or a Sentry
 * app, on sentry.io or self-hosted Sentry).
 *
 * Docs read 2026-11-11 (markdown versions of the pages):
 *   https://docs.sentry.io/organization/integrations/integration-platform/webhooks/
 *     (headers Request-ID, Sentry-Hook-Resource, Sentry-Hook-Timestamp,
 *     Sentry-Hook-Signature; the signature is the hex HMAC-SHA256 of the exact
 *     request body under the integration's Client Secret; "Webhooks should
 *     respond within 1 second")
 *   .../webhooks/issue-alerts/  (Sentry-Hook-Resource: event_alert; action is
 *                                always "triggered"; payload example)
 *   .../webhooks/metric-alerts/ (Sentry-Hook-Resource: metric_alert; action is
 *                                critical, warning or resolved; payload example)
 *   .../webhooks/issues/        (Sentry-Hook-Resource: issue; action created,
 *                                resolved, assigned, archived or unresolved;
 *                                payload example for "created")
 *
 * Not translated: Sentry's older "Webhooks" legacy plugin, which sends a
 * different body and no signature, and the other integration resources
 * (installation, comment, error, seer, preprod_artifact).
 */

import { at, idOf, isRecord, nonEmpty, str } from "../json";
import { buildPing, capitalize, correlationId, joinParts, link, LIMITS, text, type LinkPolicy } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured, hexHmacMatches, verdict } from "./common";

/** Self-hosted Sentry lives on any host, so any https link is accepted. */
const LINKS: LinkPolicy = { anyHttps: true };

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.SENTRY_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  return verdict(await hexHmacMatches("SHA-256", secret, ctx.rawBody, ctx.headers.get("sentry-hook-signature")));
}

function translate({ headers, payload }: TranslateInput): Translation {
  const resource = headers.get("sentry-hook-resource")?.trim();
  if (resource === undefined || resource === "") {
    return invalid("Missing Sentry-Hook-Resource header.");
  }
  // "A unique identifier for tracking and debugging specific events."
  const requestId = headers.get("request-id");

  switch (resource) {
    case "event_alert":
      return issueAlert(payload, requestId);
    case "issue":
      return issueChange(payload, requestId);
    case "metric_alert":
      return metricAlert(payload, requestId);
    default:
      return ignored(`Resource ${label(resource)} is not translated.`);
  }
}

function issueAlert(payload: Record<string, unknown>, requestId: string | null): Translation {
  const action = str(payload, "action");
  if (action !== undefined && action !== "triggered") {
    return ignored(`event_alert action ${label(action)} is not translated.`);
  }
  const event = at(payload, "data", "event");
  const issueId = idOf(event, "issue_id");
  const eventId = nonEmpty(event, "event_id");
  if (!isRecord(event) || (issueId === undefined && eventId === undefined)) {
    return invalid("Missing data.event.issue_id and data.event.event_id.");
  }

  const rule = nonEmpty(payload, "data", "triggered_rule");
  return accept(
    buildPing({
      title: rule === undefined ? "Issue alert" : `Alert: ${rule}`,
      message: joinParts([capitalize(str(event, "level") ?? ""), nonEmpty(event, "title") ?? str(event, "message")], LIMITS.message),
      correlationId: issueId === undefined ? correlationId("sentry", "event", eventId ?? "") : correlationId("sentry", "issue", issueId),
      link: link(at(event, "web_url"), LINKS, "View event"),
    }),
    { deliveryId: requestId, event: "event_alert", objectId: eventId ?? issueId ?? "", state: "triggered" },
  );
}

function issueChange(payload: Record<string, unknown>, requestId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (action !== "created" && action !== "resolved") {
    return ignored(`issue action ${label(action)} is not translated.`);
  }
  const issue = at(payload, "data", "issue");
  const id = idOf(issue, "id");
  const issueTitle = str(issue, "title");
  if (!isRecord(issue) || id === undefined || issueTitle === undefined) {
    return invalid("Missing data.issue.id or data.issue.title.");
  }

  return accept(
    buildPing({
      title: `${nonEmpty(issue, "shortId") ?? "Issue"} ${action}`,
      message: joinParts(
        [capitalize(str(issue, "level") ?? ""), nonEmpty(issue, "project", "slug"), issueTitle],
        LIMITS.message,
      ),
      correlationId: correlationId("sentry", "issue", id),
      link: link(at(issue, "web_url"), LINKS, "View issue"),
    }),
    { deliveryId: requestId, event: "issue", objectId: id, state: action },
  );
}

function metricAlert(payload: Record<string, unknown>, requestId: string | null): Translation {
  const action = str(payload, "action");
  if (action === undefined) {
    return invalid("Missing action.");
  }
  if (action !== "critical" && action !== "warning" && action !== "resolved") {
    return ignored(`metric_alert action ${label(action)} is not translated.`);
  }
  const alert = at(payload, "data", "metric_alert");
  const id = idOf(alert, "id");
  if (!isRecord(alert) || id === undefined) {
    return invalid("Missing data.metric_alert.id.");
  }

  const ruleName = nonEmpty(alert, "alert_rule", "name");
  const projects = at(alert, "projects");
  const projectNames = Array.isArray(projects)
    ? projects.filter((p): p is string => typeof p === "string").slice(0, 3).join(", ")
    : "";
  return accept(
    buildPing({
      title: text(nonEmpty(payload, "data", "description_title") ?? `${capitalize(action)}: ${ruleName ?? "Metric alert"}`, LIMITS.title),
      message: joinParts([firstLine(str(payload, "data", "description_text")), projectNames], LIMITS.message),
      correlationId: correlationId("sentry", "metric_alert", id),
      urgent: action === "critical",
      link: link(at(payload, "data", "web_url"), LINKS, "View alert"),
    }),
    { deliveryId: requestId, event: "metric_alert", objectId: id, state: action },
  );
}

/**
 * The first line of a description. Sentry's own sample shows the separator as a
 * literal backslash and "n", so that is treated as a line break too.
 */
function firstLine(value: string | undefined): string {
  return value === undefined ? "" : (value.split(/\r?\n|\\n/)[0] ?? "");
}

export const sentry: Provider = {
  id: "sentry",
  displayName: "Sentry",
  verify,
  translate,
};
