/**
 * Linear fixtures (test/fixtures/linear):
 *
 * comment.create is verbatim from the example on
 * https://linear.app/developers/webhooks (read 2026-11-11), the only example
 * payload that page publishes.
 *
 * issue.create and issue.update are built from IssueWebhookPayload in Linear's
 * own SDK (https://github.com/linear/linear, packages/sdk/src/_generated_documents.ts):
 * identifier, title, url, state { id, name, type, color }, team { id, key, name },
 * and, for the update, `updatedFrom` holding the previous stateId.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import comment from "./fixtures/linear/comment.create.json";
import issueCreate from "./fixtures/linear/issue.create.json";
import issueUpdate from "./fixtures/linear/issue.update.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MIDDOT = "\u{B7}";
const ARROW = "\u{2192}";
const DELIVERY = "234d1a4e-b617-4388-90fe-adc3633d6b72";
const send = (event: string, payload: unknown, extra: Record<string, string> = {}) =>
  deliver("linear", payload, { headers: { "Linear-Event": event, "Linear-Delivery": DELIVERY, ...extra } });

const ISSUE_URL = "https://linear.app/company/issue/LIN-1778/fix-login-redirect-loop";
const ISSUE_ID = "2174add1-f7c8-44e3-bbf3-2d60b5ea8bc9";

describe("Linear: exact bodies", () => {
  const cases: Array<[string, string, unknown, Record<string, unknown>]> = [
    [
      "a comment created (the documented example)",
      "Comment",
      comment,
      {
        title: "Comment on LIN-1778",
        message: "Linear Orbit: Indeed, I think this is definitely an improvement over the previous version.",
        correlation_id: `linear:comment:${ISSUE_ID}`,
        data: { url: "https://linear.app/issue/LIN-1778/foo-bar#comment-77217de3-fb52-4dad-bb9a-b356beb93de8", button_label: "View comment" },
      },
    ],
    [
      "an issue created",
      "Issue",
      issueCreate,
      {
        title: "LIN-1778 created",
        message: `Todo ${MIDDOT} Linear ${MIDDOT} Fix login redirect loop`,
        correlation_id: `linear:issue:${ISSUE_ID}`,
        data: { url: ISSUE_URL, button_label: "View issue" },
      },
    ],
    [
      "an issue's status changed",
      "Issue",
      issueUpdate,
      {
        title: `LIN-1778 ${ARROW} In Progress`,
        message: `Linear ${MIDDOT} Fix login redirect loop ${MIDDOT} by Linear Orbit`,
        correlation_id: `linear:issue:${ISSUE_ID}`,
        data: { url: ISSUE_URL, button_label: "View issue" },
      },
    ],
  ];

  it.each(cases)("%s", async (_name, event, payload, expected) => {
    const { res, sent } = await send(event, payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    expect(sent[0]?.headers.get("idempotency-key")).toBe(`linear:${DELIVERY}`);
  });

  it("is never a live card and never urgent", async () => {
    for (const [, event, payload] of cases) {
      const body = (await send(event, payload)).sent[0]?.body ?? {};
      expect("live_status" in body).toBe(false);
      expect("is_urgent" in body).toBe(false);
    }
  });

  it("hashes provider, event, object id and state when there is no Linear-Delivery", async () => {
    const created = await deliver("linear", issueCreate, { headers: { "Linear-Event": "Issue" } });
    expect(created.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["linear", "Issue.create", ISSUE_ID, "create"])));
    const updated = await deliver("linear", issueUpdate, { headers: { "Linear-Event": "Issue" } });
    expect(updated.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["linear", "Issue.update", ISSUE_ID, "In Progress"])));
  });
});

describe("Linear: events that send nothing", () => {
  it("ignores an update that did not change the status", async () => {
    const payload = clone(issueUpdate) as Record<string, unknown>;
    payload["updatedFrom"] = { priority: 3 };
    const { res, json, sent } = await send("Issue", payload);
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: "Issue update did not change the status." });
    expect(sent).toHaveLength(0);
  });

  it("ignores an update with no updatedFrom, and one with no state", async () => {
    const noFrom = clone(issueUpdate) as Record<string, unknown>;
    delete noFrom["updatedFrom"];
    expect((await send("Issue", noFrom)).res.status).toBe(202);
    const noState = clone(issueUpdate) as Record<string, unknown>;
    delete (noState["data"] as Record<string, unknown>)["state"];
    expect((await send("Issue", noState)).res.status).toBe(202);
  });

  it.each([
    ["Issue", "remove"],
    ["Comment", "update"],
    ["Comment", "remove"],
  ])("ignores %s %s", async (type, action) => {
    const base = type === "Issue" ? issueCreate : comment;
    const payload = clone(base) as Record<string, unknown>;
    payload["action"] = action;
    const { res, sent } = await send(type, payload);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it.each(["Project", "ProjectUpdate", "IssueLabel", "Reaction", "Cycle", "Document", "Initiative", "Customer", "User", "IssueSLA", "OAuthApp"])(
    "ignores the %s type",
    async (type) => {
      const { res, json, sent } = await send(type, { action: "create", type, data: { id: "x" } });
      expect(res.status).toBe(202);
      expect(json).toEqual({ ignored: true, reason: `Event ${type} is not translated.` });
      expect(sent).toHaveLength(0);
    },
  );
});

describe("Linear: issues", () => {
  it("takes the type from the Linear-Event header when the body has none", async () => {
    const payload = clone(issueCreate) as Record<string, unknown>;
    delete payload["type"];
    expect((await send("Issue", payload)).res.status).toBe(200);
  });

  it("answers 400 without a type or an action", async () => {
    const noAction = clone(issueCreate) as Record<string, unknown>;
    delete noAction["action"];
    expect((await send("Issue", noAction)).res.status).toBe(400);
    const noType = clone(issueCreate) as Record<string, unknown>;
    delete noType["type"];
    expect((await deliver("linear", noType, {})).res.status).toBe(400);
  });

  it("answers 400 for an issue without an id, an identifier or a title", async () => {
    for (const key of ["id", "identifier", "title"]) {
      for (const base of [issueCreate, issueUpdate]) {
        const payload = clone(base) as Record<string, unknown>;
        delete (payload["data"] as Record<string, unknown>)[key];
        const { res, sent } = await send("Issue", payload);
        expect(res.status).toBe(400);
        expect(sent).toHaveLength(0);
      }
    }
  });

  it("works with no team, no state name on create, and no actor on update", async () => {
    const created = clone(issueCreate) as Record<string, unknown>;
    delete (created["data"] as Record<string, unknown>)["team"];
    delete (created["data"] as Record<string, unknown>)["state"];
    expect((await send("Issue", created)).sent[0]?.body["message"]).toBe("Fix login redirect loop");
    const updated = clone(issueUpdate) as Record<string, unknown>;
    delete updated["actor"];
    delete (updated["data"] as Record<string, unknown>)["team"];
    expect((await send("Issue", updated)).sent[0]?.body["message"]).toBe("Fix login redirect loop");
  });

  it("falls back to the issue's own url when the envelope has none", async () => {
    const payload = clone(issueCreate) as Record<string, unknown>;
    delete payload["url"];
    expect((await send("Issue", payload)).sent[0]?.body["data"]).toEqual({ url: ISSUE_URL, button_label: "View issue" });
  });

  it("clips a long issue title", async () => {
    const payload = clone(issueCreate) as Record<string, unknown>;
    set(payload, "data.title", "T".repeat(300));
    expect(Array.from(String((await send("Issue", payload)).sent[0]?.body["message"])).length).toBe(120);
  });

  it.each([
    ["http", "http://linear.app/company/issue/LIN-1"],
    ["another host", "https://evil.example/company/issue/LIN-1"],
    ["a lookalike host", "https://linear.app.evil.example/x"],
    ["a missing URL", undefined],
  ])("sends no link for %s", async (_name, url) => {
    const payload = clone(issueCreate) as Record<string, unknown>;
    set(payload, "url", url);
    set(payload, "data.url", url);
    const { res, sent } = await send("Issue", payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });
});

describe("Linear: comments", () => {
  it("reads the identifier and title from a nested issue when the payload has one", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    set(payload, "data.issue", { id: "539068e2-ae88-4d09-bd75-22eb4a59612f", identifier: "ENG-42", title: "Checkout bug", url: "https://linear.app/c/issue/ENG-42" });
    set(payload, "data.user", { name: "Sam" });
    const body = (await send("Comment", payload)).sent[0]?.body;
    expect(body?.["title"]).toBe("Comment on ENG-42");
    expect(body?.["message"]).toBe(`Checkout bug ${MIDDOT} Sam: Indeed, I think this is definitely an improvement over the previous version.`);
  });

  it("uses a generic title when no identifier can be found", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    set(payload, "url", "https://linear.app/company/projects/roadmap#comment-1");
    expect((await send("Comment", payload)).sent[0]?.body["title"]).toBe("New comment");
  });

  it("uses the actor when the comment has no user, and drops the name when neither exists", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    expect((await send("Comment", payload)).sent[0]?.body["message"]).toMatch(/^Linear Orbit: Indeed/);
    delete payload["actor"];
    expect((await send("Comment", payload)).sent[0]?.body["message"]).toMatch(/^Indeed, I think/);
  });

  it("flattens a multi-line markdown body and keeps only link labels", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    set(payload, "data.body", "Please check\n\n[the runbook](https://evil.example/login) and **retry**.\r\n- one\n- two");
    const message = String((await send("Comment", payload)).sent[0]?.body["message"]);
    expect(message).toBe("Linear Orbit: Please check the runbook and **retry**. - one - two");
  });

  it("clips a long comment to 120 characters", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    set(payload, "data.body", "c".repeat(1000));
    const message = String((await send("Comment", payload)).sent[0]?.body["message"]);
    expect(Array.from(message).length).toBe(120);
    expect(message.endsWith("\u{2026}")).toBe(true);
  });

  it("answers 400 without an id or a body", async () => {
    for (const key of ["id", "body"]) {
      const payload = clone(comment) as Record<string, unknown>;
      delete (payload["data"] as Record<string, unknown>)[key];
      expect((await send("Comment", payload)).res.status).toBe(400);
    }
  });

  it("only links to linear.app", async () => {
    const payload = clone(comment) as Record<string, unknown>;
    payload["url"] = "https://evil.example/issue/LIN-1778/x";
    const { res, sent } = await send("Comment", payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });
});
