/**
 * Linear webhooks.
 *
 * Docs read 2026-11-11:
 *   https://linear.app/developers/webhooks
 *     (headers Linear-Delivery, Linear-Event, Linear-Signature,
 *     Linear-Timestamp; the data-change payload { action, actor, type, data,
 *     url, updatedFrom, createdAt, webhookTimestamp, webhookId } with a Comment
 *     example; Linear-Signature is the hex HMAC-SHA256 of the raw body under
 *     the webhook's signing secret, and the body's `webhookTimestamp`
 *     (milliseconds) should be within a minute of now to stop replays)
 *   https://github.com/linear/linear/tree/master/packages/sdk/src/webhooks
 *     (Linear's own SDK: the same two checks, and the 60 second window)
 *   https://github.com/linear/linear/blob/master/packages/sdk/src/_generated_documents.ts
 *     (IssueWebhookPayload and CommentWebhookPayload field lists: identifier,
 *     title, url, state { name }, team { name }, issue { identifier }, user)
 *
 * The page's only example payload is a Comment. The Issue fixtures are built
 * from the SDK's IssueWebhookPayload.
 */

import { hmac, timingSafeEqual, utf8, fromHex } from "../crypto";
import { at, has, idOf, isRecord, nonEmpty, str } from "../json";
import { buildPing, correlationId, joinParts, link, LIMITS } from "../ping";
import { accept, ignored, invalid, label } from "../translate";
import type { Provider, RequestContext, TranslateInput, Translation, Verification } from "../types";
import { configured } from "./common";

const LINKS = { hosts: ["linear.app"] } as const;

/** How far `webhookTimestamp` may be from now, in milliseconds. */
export const TIMESTAMP_TOLERANCE_MS = 60_000;

async function verify(ctx: RequestContext): Promise<Verification> {
  const secret = configured(ctx.env.LINEAR_WEBHOOK_SECRET);
  if (secret === undefined) {
    return "not_configured";
  }
  const header = ctx.headers.get("linear-signature")?.trim();
  const provided = header === undefined ? null : fromHex(header);
  if (provided === null || provided.byteLength !== 32) {
    return "failed";
  }
  const expected = await hmac("SHA-256", utf8(secret), ctx.rawBody);
  if (!timingSafeEqual(provided, expected)) {
    return "failed";
  }

  // Signature is good. Now the replay window, from the signed body (the
  // Linear-Timestamp header is not signed, so it is not trusted).
  let timestamp: unknown;
  try {
    timestamp = at(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(ctx.rawBody)), "webhookTimestamp");
  } catch {
    return "failed";
  }
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    return "failed";
  }
  return Math.abs(ctx.nowMs - timestamp) <= TIMESTAMP_TOLERANCE_MS ? "verified" : "failed";
}

function translate({ headers, payload }: TranslateInput): Translation {
  const type = str(payload, "type") ?? headers.get("linear-event")?.trim();
  const action = str(payload, "action");
  if (type === undefined || type === "" || action === undefined) {
    return invalid("Missing type or action.");
  }
  const deliveryId = headers.get("linear-delivery");

  if (type === "Issue") {
    if (action === "create") {
      return issueCreated(payload, deliveryId);
    }
    if (action === "update") {
      return issueUpdated(payload, deliveryId);
    }
    return ignored(`Issue action ${label(action)} is not translated.`);
  }
  if (type === "Comment") {
    return action === "create" ? commentCreated(payload, deliveryId) : ignored(`Comment action ${label(action)} is not translated.`);
  }
  return ignored(`Event ${label(type)} is not translated.`);
}

interface IssueFields {
  id: string;
  identifier: string;
  title: string;
}

function issueFields(payload: Record<string, unknown>): IssueFields | undefined {
  const data = at(payload, "data");
  const id = idOf(data, "id");
  const identifier = nonEmpty(data, "identifier");
  const title = str(data, "title");
  return id === undefined || identifier === undefined || title === undefined ? undefined : { id, identifier, title };
}

function issueCreated(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const issue = issueFields(payload);
  if (issue === undefined) {
    return invalid("Missing data.id, data.identifier or data.title.");
  }
  return accept(
    buildPing({
      title: `${issue.identifier} created`,
      message: joinParts([nonEmpty(payload, "data", "state", "name"), nonEmpty(payload, "data", "team", "name"), issue.title], LIMITS.message),
      correlationId: correlationId("linear", "issue", issue.id),
      link: link(at(payload, "url") ?? at(payload, "data", "url"), LINKS, "View issue"),
    }),
    { deliveryId, event: "Issue.create", objectId: issue.id, state: "create" },
  );
}

function issueUpdated(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  // `updatedFrom` holds the previous value of every property that changed, so
  // a status change is an update whose `updatedFrom` has `stateId`.
  const stateName = nonEmpty(payload, "data", "state", "name");
  if (!has(at(payload, "updatedFrom"), "stateId") || stateName === undefined) {
    return ignored("Issue update did not change the status.");
  }
  const issue = issueFields(payload);
  if (issue === undefined) {
    return invalid("Missing data.id, data.identifier or data.title.");
  }
  const actor = nonEmpty(payload, "actor", "name");
  return accept(
    buildPing({
      title: `${issue.identifier} → ${stateName}`,
      message: joinParts([nonEmpty(payload, "data", "team", "name"), issue.title, actor === undefined ? "" : `by ${actor}`], LIMITS.message),
      correlationId: correlationId("linear", "issue", issue.id),
      link: link(at(payload, "url") ?? at(payload, "data", "url"), LINKS, "View issue"),
    }),
    { deliveryId, event: "Issue.update", objectId: issue.id, state: stateName },
  );
}

function commentCreated(payload: Record<string, unknown>, deliveryId: string | null): Translation {
  const data = at(payload, "data");
  const id = idOf(data, "id");
  const body = str(data, "body");
  if (!isRecord(data) || id === undefined || body === undefined) {
    return invalid("Missing data.id or data.body.");
  }

  // Newer payloads nest the issue; the documented example only has its URL,
  // whose path holds the identifier ("/issue/LIN-1778/...").
  const identifier = nonEmpty(data, "issue", "identifier") ?? /\/issue\/([A-Za-z0-9]+-\d+)/.exec(str(payload, "url") ?? "")?.[1];
  const author = nonEmpty(data, "user", "name") ?? nonEmpty(payload, "actor", "name");
  return accept(
    buildPing({
      title: identifier === undefined ? "New comment" : `Comment on ${identifier}`,
      message: joinParts([nonEmpty(data, "issue", "title"), author === undefined ? body : `${author}: ${body}`], LIMITS.message),
      correlationId: correlationId("linear", "comment", id),
      link: link(at(payload, "url"), LINKS, "View comment"),
    }),
    { deliveryId, event: "Comment.create", objectId: id, state: "create" },
  );
}

export const linear: Provider = {
  id: "linear",
  displayName: "Linear",
  verify,
  translate,
};
