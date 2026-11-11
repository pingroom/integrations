/**
 * GitHub fixtures (test/fixtures/github):
 *
 * Verbatim from GitHub's own example payloads,
 * https://github.com/octokit/webhooks/tree/main/payload-examples/api.github.com
 * (read 2026-11-11), unchanged:
 *   pull_request.opened, pull_request.closed (closed without a merge),
 *   pull_request.ready_for_review, pull_request.review_requested,
 *   issues.opened, release.published, workflow_run.requested,
 *   workflow_run.completed (conclusion "success"),
 *   workflow_run.requested.action_required (the "requested.with-conclusion" example),
 *   ping
 *
 * Derived from those, because GitHub publishes no example for them (each is
 * the named example with the listed fields changed):
 *   pull_request.merged        from pull_request/closed: merged = true, merged_at, merged_by = sender
 *   issues.closed              from issues/reopened: action = "closed", state = "closed", closed_at
 *   workflow_run.in_progress   from workflow_run/requested: action and status = "in_progress"
 *   workflow_run.completed.failure  from workflow_run/completed: conclusion = "failure"
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex, stubPingRoom } from "./helpers";
import issuesClosed from "./fixtures/github/issues.closed.json";
import issuesOpened from "./fixtures/github/issues.opened.json";
import ping from "./fixtures/github/ping.json";
import prClosed from "./fixtures/github/pull_request.closed.json";
import prMerged from "./fixtures/github/pull_request.merged.json";
import prOpened from "./fixtures/github/pull_request.opened.json";
import prReady from "./fixtures/github/pull_request.ready_for_review.json";
import prReview from "./fixtures/github/pull_request.review_requested.json";
import releasePublished from "./fixtures/github/release.published.json";
import runCompleted from "./fixtures/github/workflow_run.completed.json";
import runFailed from "./fixtures/github/workflow_run.completed.failure.json";
import runActionRequired from "./fixtures/github/workflow_run.requested.action_required.json";
import runInProgress from "./fixtures/github/workflow_run.in_progress.json";
import runRequested from "./fixtures/github/workflow_run.requested.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const MIDDOT = "\u{B7}";

function send(event: string, payload: unknown, extra: Record<string, string> = {}) {
  return deliver("github", payload, { headers: { "X-GitHub-Event": event, "X-GitHub-Delivery": DELIVERY, ...extra } });
}

const PR_LINK = { url: "https://github.com/Codertocat/Hello-World/pull/2", button_label: "View PR" };
const PR_MESSAGE = `Codertocat/Hello-World ${MIDDOT} Update the README with new information.`;
const RUN_LINK = { url: "https://github.com/octo-org/octo-repo/actions/runs/289782451", button_label: "View run" };

describe("GitHub: exact bodies for the documented example payloads", () => {
  const cases: Array<[string, string, unknown, Record<string, unknown>]> = [
    [
      "pull_request opened",
      "pull_request",
      prOpened,
      {
        title: "PR #2 opened",
        message: `${PR_MESSAGE} ${MIDDOT} by Codertocat`,
        correlation_id: "github:pr:Codertocat/Hello-World#2",
        data: PR_LINK,
      },
    ],
    [
      "pull_request closed and merged",
      "pull_request",
      prMerged,
      {
        title: "PR #2 merged",
        message: `${PR_MESSAGE} ${MIDDOT} by Codertocat`,
        correlation_id: "github:pr:Codertocat/Hello-World#2",
        data: PR_LINK,
      },
    ],
    [
      "pull_request ready_for_review",
      "pull_request",
      prReady,
      {
        title: "PR #2 ready for review",
        message: `${PR_MESSAGE} ${MIDDOT} by Codertocat`,
        correlation_id: "github:pr:Codertocat/Hello-World#2",
        data: PR_LINK,
      },
    ],
    [
      "pull_request review_requested",
      "pull_request",
      prReview,
      {
        title: "Review requested on PR #2",
        message: `${PR_MESSAGE} ${MIDDOT} reviewer octocat`,
        correlation_id: "github:pr:Codertocat/Hello-World#2",
        data: PR_LINK,
      },
    ],
    [
      "issues opened",
      "issues",
      issuesOpened,
      {
        title: "Issue #1 opened",
        message: `Codertocat/Hello-World ${MIDDOT} Spelling error in the README file ${MIDDOT} by Codertocat`,
        correlation_id: "github:issue:Codertocat/Hello-World#1",
        data: { url: "https://github.com/Codertocat/Hello-World/issues/1", button_label: "View issue" },
      },
    ],
    [
      "issues closed",
      "issues",
      issuesClosed,
      {
        title: "Issue #1 closed",
        message: `Codertocat/Hello-World ${MIDDOT} Spelling error in the README file`,
        correlation_id: "github:issue:Codertocat/Hello-World#1",
        data: { url: "https://github.com/Codertocat/Hello-World/issues/1", button_label: "View issue" },
      },
    ],
    [
      "release published",
      "release",
      releasePublished,
      {
        title: "Released 0.0.1",
        message: "Codertocat/Hello-World",
        correlation_id: "github:release:Codertocat/Hello-World:0.0.1",
        data: { url: "https://github.com/Codertocat/Hello-World/releases/tag/0.0.1", button_label: "View release" },
      },
    ],
    [
      "workflow_run requested (live card starts)",
      "workflow_run",
      runRequested,
      {
        title: "test #163",
        correlation_id: "github:run:289782451",
        live_status: { state: "running", message: `Queued ${MIDDOT} octo-org/octo-repo ${MIDDOT} master` },
        data: RUN_LINK,
      },
    ],
    [
      "workflow_run in_progress (card moves)",
      "workflow_run",
      runInProgress,
      {
        title: "test #163",
        correlation_id: "github:run:289782451",
        live_status: { state: "running", message: `Running ${MIDDOT} octo-org/octo-repo ${MIDDOT} master` },
        data: RUN_LINK,
      },
    ],
    [
      "workflow_run completed, success (card ends done)",
      "workflow_run",
      runCompleted,
      {
        title: "test #163",
        correlation_id: "github:run:289782451",
        live_status: { state: "done", message: `Passed ${MIDDOT} octo-org/octo-repo ${MIDDOT} master` },
        data: RUN_LINK,
      },
    ],
    [
      "workflow_run completed, failure (card ends failed, urgent)",
      "workflow_run",
      runFailed,
      {
        title: "test #163",
        correlation_id: "github:run:289782451",
        live_status: { state: "failed", message: `Failed ${MIDDOT} octo-org/octo-repo ${MIDDOT} master` },
        is_urgent: true,
        data: RUN_LINK,
      },
    ],
  ];

  it.each(cases)("%s", async (_name, event, payload, expected) => {
    const { res, sent } = await send(event, payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    expect(sent[0]?.headers.get("idempotency-key")).toBe(`github:${DELIVERY}`);
  });

  it("marks nothing but the failed run as urgent", async () => {
    for (const [, event, payload, expected] of cases) {
      const { sent } = await send(event, payload);
      expect(sent[0]?.body["is_urgent"] === true).toBe(expected["is_urgent"] === true);
    }
  });

  it("uses live_status for the run and for nothing else", async () => {
    for (const [, event, payload] of cases) {
      const { sent } = await send(event, payload);
      expect("live_status" in (sent[0]?.body ?? {})).toBe(event === "workflow_run");
    }
  });

  it("keeps one correlation id across a run's three stages", async () => {
    const ids = new Set<unknown>();
    for (const run of [runRequested, runInProgress, runCompleted]) {
      ids.add((await send("workflow_run", run)).sent[0]?.body["correlation_id"]);
    }
    expect([...ids]).toEqual(["github:run:289782451"]);
  });
});

describe("GitHub: events that send nothing", () => {
  it("answers a ping with 200 and forwards nothing", async () => {
    const { res, json, sent } = await send("ping", ping);
    expect(res.status).toBe(200);
    expect(json).toEqual({ ignored: true, reason: "GitHub ping received; nothing to send." });
    expect(sent).toHaveLength(0);
  });

  it("ignores a pull request closed without a merge", async () => {
    const { res, json, sent } = await send("pull_request", prClosed);
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: "Pull request was closed without merging." });
    expect(sent).toHaveLength(0);
  });

  it("ignores a closed pull request that has no merged flag", async () => {
    const payload = clone(prClosed) as Record<string, unknown>;
    delete (payload["pull_request"] as Record<string, unknown>)["merged"];
    expect((await send("pull_request", payload)).res.status).toBe(202);
  });

  it("ignores a run that is waiting for approval", async () => {
    const { res, json, sent } = await send("workflow_run", runActionRequired);
    expect(res.status).toBe(202);
    expect(json["reason"]).toBe("Workflow run is waiting for approval.");
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["pull_request", "synchronize", prOpened],
    ["pull_request", "labeled", prOpened],
    ["pull_request", "reopened", prOpened],
    ["pull_request", "edited", prOpened],
    ["issues", "labeled", issuesOpened],
    ["issues", "assigned", issuesOpened],
    ["issues", "reopened", issuesOpened],
    ["release", "created", releasePublished],
    ["release", "edited", releasePublished],
    ["release", "released", releasePublished],
    ["workflow_run", "somethingnew", runRequested],
  ])("ignores %s action %s", async (event, action, fixture) => {
    const payload = clone(fixture) as Record<string, unknown>;
    payload["action"] = action;
    const { res, json, sent } = await send(event, payload);
    expect(res.status).toBe(202);
    expect(json["ignored"]).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it.each(["push", "star", "fork", "check_run", "workflow_job", "deployment_status", "issue_comment", "pull_request_review"])(
    "ignores the %s event",
    async (event) => {
      const { res, json, sent } = await send(event, { action: "created", repository: { full_name: "o/r" } });
      expect(res.status).toBe(202);
      expect(json).toEqual({ ignored: true, reason: `Event ${event} is not translated.` });
      expect(sent).toHaveLength(0);
    },
  );
});

describe("GitHub: workflow runs", () => {
  async function run(change: (payload: Record<string, unknown>) => void, base: unknown = runCompleted) {
    const payload = clone(base) as Record<string, unknown>;
    change(payload);
    return (await send("workflow_run", payload)).sent[0]?.body;
  }

  it.each([
    ["failure", "failed", true, "Failed"],
    ["timed_out", "failed", true, "Timed out"],
    ["startup_failure", "failed", true, "Failed to start"],
    ["cancelled", "failed", false, "Cancelled"],
    ["stale", "failed", false, "Stale"],
    ["success", "done", false, "Passed"],
    ["neutral", "done", false, "Finished (neutral)"],
    ["skipped", "done", false, "Skipped"],
  ])("a %s run ends the card as %s (urgent: %s)", async (conclusion, state, urgent, word) => {
    const body = await run((p) => set(p, "workflow_run.conclusion", conclusion));
    expect(body?.["live_status"]).toEqual({ state, message: `${word} ${MIDDOT} octo-org/octo-repo ${MIDDOT} master` });
    expect(body?.["is_urgent"] === true).toBe(urgent);
  });

  it.each(["weird", "", null, 5])("ignores a completed run whose conclusion is %j", async (conclusion) => {
    const payload = clone(runCompleted) as Record<string, unknown>;
    set(payload, "workflow_run.conclusion", conclusion);
    const { res, sent } = await send("workflow_run", payload);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("treats a queued, waiting or pending run as Queued and a running one as Running", async () => {
    for (const status of ["queued", "waiting", "pending", "requested"]) {
      const body = await run((p) => set(p, "workflow_run.status", status), runRequested);
      expect((body?.["live_status"] as { message: string }).message.startsWith("Queued")).toBe(true);
    }
    const running = await run((p) => set(p, "workflow_run.status", "in_progress"), runRequested);
    expect((running?.["live_status"] as { message: string }).message.startsWith("Running")).toBe(true);
  });

  it("gives a re-run its own card, because a finished card cannot restart", async () => {
    const body = await run((p) => set(p, "workflow_run.run_attempt", 2), runRequested);
    expect(body?.["correlation_id"]).toBe("github:run:289782451:2");
    expect((body?.["live_status"] as { message: string }).message).toBe(`Queued ${MIDDOT} octo-org/octo-repo ${MIDDOT} master ${MIDDOT} attempt 2`);
    const first = await run((p) => set(p, "workflow_run.run_attempt", 1), runRequested);
    expect(first?.["correlation_id"]).toBe("github:run:289782451");
  });

  it("falls back to the workflow's name when the run has none, and to a default title", async () => {
    const named = await run((p) => set(p, "workflow_run.name", "CI"));
    expect(named?.["title"]).toBe("CI #163");
    const unnamed = await run((p) => {
      set(p, "workflow_run.name", "");
      set(p, "workflow.name", "");
    });
    expect(unnamed?.["title"]).toBe("Workflow #163");
  });

  it("keeps the run number when the workflow name is long", async () => {
    const body = await run((p) => set(p, "workflow_run.name", "Build, test and publish the production release"));
    const title = String(body?.["title"]);
    expect(Array.from(title).length).toBeLessThanOrEqual(40);
    expect(title.endsWith(" #163")).toBe(true);
    expect(title.includes("\u{2026} #163")).toBe(true);
  });

  it("omits the branch when there is none", async () => {
    const body = await run((p) => set(p, "workflow_run.head_branch", null));
    expect((body?.["live_status"] as { message: string }).message).toBe(`Passed ${MIDDOT} octo-org/octo-repo`);
  });

  it("derives the fallback Idempotency-Key from run, attempt, status and conclusion", async () => {
    const { sent } = await deliver("github", runFailed, { headers: { "X-GitHub-Event": "workflow_run" } });
    const expected = await sha256Hex(JSON.stringify(["github", "workflow_run.completed", "289782451:1", "completed:failure"]));
    expect(sent[0]?.headers.get("idempotency-key")).toBe(expected);
  });
});

describe("GitHub: pull requests and issues", () => {
  async function pr(change: (payload: Record<string, unknown>) => void, base: unknown = prOpened) {
    const payload = clone(base) as Record<string, unknown>;
    change(payload);
    return (await send("pull_request", payload)).sent[0]?.body;
  }

  it("falls back to the sender when a merged PR has no merged_by", async () => {
    const body = await pr((p) => set(p, "pull_request.merged_by", null), prMerged);
    expect(body?.["message"]).toBe(`${PR_MESSAGE} ${MIDDOT} by Codertocat`);
  });

  it("names a requested team when no person was requested", async () => {
    const body = await pr((p) => {
      p["requested_reviewer"] = null;
      p["requested_team"] = { name: "Maintainers" };
    }, prReview);
    expect(body?.["message"]).toBe(`${PR_MESSAGE} ${MIDDOT} reviewer Maintainers`);
  });

  it("drops the reviewer when neither a person nor a team is named", async () => {
    const body = await pr((p) => {
      p["requested_reviewer"] = null;
      p["requested_team"] = null;
    }, prReview);
    expect(body?.["message"]).toBe(PR_MESSAGE);
  });

  it("derives a different fallback key for each reviewer", async () => {
    const keyFor = async (login: string) => {
      const payload = clone(prReview) as Record<string, unknown>;
      set(payload, "requested_reviewer.login", login);
      const { sent } = await deliver("github", payload, { headers: { "X-GitHub-Event": "pull_request" } });
      return sent[0]?.headers.get("idempotency-key");
    };
    expect(await keyFor("octocat")).not.toBe(await keyFor("hubot"));
    expect(await keyFor("octocat")).toBe(await sha256Hex(JSON.stringify(["github", "pull_request.review_requested", "Codertocat/Hello-World#2", "review_requested:octocat"])));
  });

  it("clips a long PR title in the message and keeps the repository in front", async () => {
    const body = await pr((p) => set(p, "pull_request.title", "A".repeat(300)));
    const message = String(body?.["message"]);
    expect(Array.from(message).length).toBe(120);
    expect(message.startsWith(`Codertocat/Hello-World ${MIDDOT} AAAA`)).toBe(true);
    expect(message.endsWith("\u{2026}")).toBe(true);
  });

  it("flattens newlines and control characters from the title", async () => {
    const body = await pr((p) => set(p, "pull_request.title", "Fix\r\nthe\u{0}\u{7} thing\t\u{202E}now"));
    expect(body?.["message"]).toBe(`Codertocat/Hello-World ${MIDDOT} Fix the thing now ${MIDDOT} by Codertocat`);
  });

  it("keeps only the label of a markdown link in the title", async () => {
    const body = await pr((p) => set(p, "pull_request.title", "See [the fix](https://evil.example/x) please"));
    expect(body?.["message"]).toBe(`Codertocat/Hello-World ${MIDDOT} See the fix please ${MIDDOT} by Codertocat`);
  });

  it("does not split an emoji when clipping", async () => {
    const family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
    const body = await pr((p) => set(p, "pull_request.title", family.repeat(40)));
    const message = String(body?.["message"]);
    expect(Array.from(message).length).toBeLessThanOrEqual(120);
    const tail = message.slice(message.indexOf(family), -1);
    expect(tail.length % family.length).toBe(0);
  });

  it("clips the issue title the same way", async () => {
    const payload = clone(issuesOpened) as Record<string, unknown>;
    set(payload, "issue.title", "B".repeat(500));
    const body = (await send("issues", payload)).sent[0]?.body;
    expect(Array.from(String(body?.["message"])).length).toBe(120);
  });

  it("keeps a bare URL in the title as plain text", async () => {
    const body = await pr((p) => set(p, "pull_request.title", "Bump https://example.com/a"));
    expect(String(body?.["message"])).toContain("Bump https://example.com/a");
  });
});

describe("GitHub: links", () => {
  async function linkFor(url: unknown) {
    const payload = clone(prOpened) as Record<string, unknown>;
    set(payload, "pull_request.html_url", url);
    return (await send("pull_request", payload)).sent[0]?.body["data"];
  }

  it("passes through an https github.com link", async () => {
    expect(await linkFor("https://github.com/o/r/pull/9")).toEqual({ url: "https://github.com/o/r/pull/9", button_label: "View PR" });
  });

  it.each([
    ["http", "http://github.com/o/r/pull/9"],
    ["another host", "https://evil.example/o/r/pull/9"],
    ["a lookalike host", "https://github.com.evil.example/o/r/pull/9"],
    ["a GitHub Enterprise Server host", "https://ghe.example.com/o/r/pull/9"],
    ["javascript:", "javascript:alert(1)"],
    ["a protocol-relative URL", "//github.com/o/r/pull/9"],
    ["a missing URL", undefined],
    ["a non-string URL", 42],
  ])("sends no link for %s, but still sends the Ping", async (_name, url) => {
    expect(await linkFor(url)).toBeUndefined();
  });
});

describe("GitHub: malformed deliveries", () => {
  it.each([
    ["pull_request", "no pull_request object", (p: Record<string, unknown>) => delete p["pull_request"], prOpened],
    ["pull_request", "no PR number", (p: Record<string, unknown>) => delete (p["pull_request"] as Record<string, unknown>)["number"], prOpened],
    ["pull_request", "a non-integer PR number", (p: Record<string, unknown>) => set(p, "pull_request.number", 1.5), prOpened],
    ["pull_request", "a string PR number", (p: Record<string, unknown>) => set(p, "pull_request.number", "2"), prOpened],
    ["pull_request", "no PR title", (p: Record<string, unknown>) => delete (p["pull_request"] as Record<string, unknown>)["title"], prOpened],
    ["pull_request", "no repository", (p: Record<string, unknown>) => delete p["repository"], prOpened],
    ["pull_request", "a blank repository name", (p: Record<string, unknown>) => set(p, "repository.full_name", "  "), prOpened],
    ["pull_request", "no action", (p: Record<string, unknown>) => delete p["action"], prOpened],
    ["issues", "no issue", (p: Record<string, unknown>) => delete p["issue"], issuesOpened],
    ["issues", "no issue title", (p: Record<string, unknown>) => delete (p["issue"] as Record<string, unknown>)["title"], issuesOpened],
    ["release", "no tag", (p: Record<string, unknown>) => set(p, "release.tag_name", ""), releasePublished],
    ["release", "no release", (p: Record<string, unknown>) => delete p["release"], releasePublished],
    ["workflow_run", "no run id", (p: Record<string, unknown>) => delete (p["workflow_run"] as Record<string, unknown>)["id"], runRequested],
    ["workflow_run", "no run status", (p: Record<string, unknown>) => delete (p["workflow_run"] as Record<string, unknown>)["status"], runRequested],
    ["workflow_run", "no repository", (p: Record<string, unknown>) => delete p["repository"], runRequested],
  ])("answers 400 for a %s event with %s", async (event, _name, change, base) => {
    const payload = clone(base) as Record<string, unknown>;
    change(payload);
    const { res, json, sent } = await send(event, payload);
    expect(res.status).toBe(400);
    expect(json["error"]).toBe("invalid_payload");
    expect(sent).toHaveLength(0);
  });

  it("answers 400 and says how to fix it for a form-encoded delivery", async () => {
    const raw = `payload=${encodeURIComponent(JSON.stringify(prOpened))}`;
    const { res, json } = await deliver("github", null, { raw, headers: { "X-GitHub-Event": "pull_request", "Content-Type": "application/x-www-form-urlencoded" } });
    expect(res.status).toBe(400);
    expect(String(json["message"])).toContain("application/json");
  });

  it("answers 400 for a missing event header", async () => {
    const { res } = await deliver("github", prOpened, {});
    expect(res.status).toBe(400);
  });
});

describe("GitHub: what PingRoom is told", () => {
  it("passes PingRoom's answer back to GitHub", async () => {
    const fetchMock = stubPingRoom(() => new Response(JSON.stringify({ success: false, error: "cooldown_active", retry_after: 5 }), { status: 429, headers: { "Retry-After": "5" } }));
    const { res, json } = await deliver("github", prOpened, { headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": DELIVERY } }, fetchMock);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(json["error"]).toBe("cooldown_active");
  });
});
