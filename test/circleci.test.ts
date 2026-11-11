/**
 * CircleCI fixtures (test/fixtures/circleci) are verbatim from the sample
 * payloads in https://circleci.com/docs/reference/outbound-webhooks-reference/
 * (read 2026-11-11):
 *   workflow-completed.github / job-completed.github
 *       "... for GitHub OAuth app and Bitbucket Cloud"
 *   workflow-completed.gitlab / job-completed.gitlab
 *       "... for GitLab, GitHub App, and Cursor Origin" (that workflow sample
 *       has status "failed")
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import jobGithub from "./fixtures/circleci/job-completed.github.json";
import jobGitlab from "./fixtures/circleci/job-completed.gitlab.json";
import workflowGithub from "./fixtures/circleci/workflow-completed.github.json";
import workflowGitlab from "./fixtures/circleci/workflow-completed.gitlab.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MIDDOT = "\u{B7}";
const send = (payload: unknown, headers: Record<string, string> = {}) => deliver("circleci", payload, { headers });

const WF_URL = "https://app.circleci.com/pipelines/github/circleci/webhook-service/130/workflows/fda08377-fe7e-46b1-8992-3a7aaecac9c3";

describe("CircleCI: exact bodies for the documented sample payloads", () => {
  const cases: Array<[string, unknown, Record<string, unknown>, string, string, string, string]> = [
    [
      "workflow-completed (GitHub), success",
      workflowGithub,
      {
        title: "Workflow passed",
        message: `webhook-service ${MIDDOT} build-test-deploy ${MIDDOT} main`,
        correlation_id: "circleci:workflow:fda08377-fe7e-46b1-8992-3a7aaecac9c3",
        data: { url: WF_URL, button_label: "View workflow" },
      },
      "3888f21b-eaa7-38e3-8f3d-75a63bba8895",
      "workflow-completed",
      "fda08377-fe7e-46b1-8992-3a7aaecac9c3",
      "success",
    ],
    [
      "workflow-completed (GitLab), failed",
      workflowGitlab,
      {
        title: "Workflow failed",
        message: `hello-world ${MIDDOT} build ${MIDDOT} main`,
        correlation_id: "circleci:workflow:c2006ece-778d-49fc-9e6e-b9965f72bee9",
        is_urgent: true,
        data: {
          url: "https://app.circleci.com/pipelines/circleci/DdaVtNusHqi24D4YT3X4eu/6EkDPZoN4ZdMKKZtBkRodt/1/workflows/c2006ece-778d-49fc-9e6e-b9965f72bee9",
          button_label: "View workflow",
        },
      },
      "cbabbb40-6084-4f91-8311-a326c0f4963a",
      "workflow-completed",
      "c2006ece-778d-49fc-9e6e-b9965f72bee9",
      "failed",
    ],
    [
      "job-completed (GitHub), success",
      jobGithub,
      {
        title: "Job passed",
        message: `webhook-service ${MIDDOT} welcome / test ${MIDDOT} main`,
        correlation_id: "circleci:job:8b91f9a8-7975-4e60-916c-f0152ccbc937",
        data: { url: WF_URL, button_label: "View workflow" },
      },
      "8bd71c28-4969-3677-8940-3e3a61c46660",
      "job-completed",
      "8b91f9a8-7975-4e60-916c-f0152ccbc937",
      "success",
    ],
    [
      "job-completed (GitLab), success",
      jobGitlab,
      {
        title: "Job passed",
        message: `hello-world ${MIDDOT} say-hello ${MIDDOT} main`,
        correlation_id: "circleci:job:2fc6977d-7e45-4271-b355-0ea894d82017",
      },
      "47a497be-4498-4da0-a4e8-2dabd889af0f",
      "job-completed",
      "2fc6977d-7e45-4271-b355-0ea894d82017",
      "success",
    ],
  ];

  it.each(cases)("%s", async (_name, payload, expected, deliveryId) => {
    const { res, sent } = await send(payload, { "circleci-event-type": String((payload as { type: string }).type) });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    // The payload's own `id` is CircleCI's documented de-duplication key.
    expect(sent[0]?.headers.get("idempotency-key")).toBe(`circleci:${deliveryId}`);
  });

  it("is an ordinary Ping, never a live card, because the events are completion events", async () => {
    for (const [, payload] of cases) {
      expect("live_status" in ((await send(payload)).sent[0]?.body ?? {})).toBe(false);
    }
  });

  it("is urgent for the failed workflow and nothing else", async () => {
    const urgent: boolean[] = [];
    for (const [, payload] of cases) {
      urgent.push((await send(payload)).sent[0]?.body["is_urgent"] === true);
    }
    expect(urgent).toEqual([false, true, false, false]);
  });

  it("hashes provider, event, object id and status when the payload has no id", async () => {
    for (const [, payload, , , event, objectId, state] of cases) {
      const copy = clone(payload) as Record<string, unknown>;
      delete copy["id"];
      const { sent } = await send(copy);
      expect(sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["circleci", event, objectId, state])));
    }
  });
});

describe("CircleCI: statuses", () => {
  async function status(base: unknown, path: string, value: string) {
    const payload = clone(base) as Record<string, unknown>;
    set(payload, path, value);
    return send(payload);
  }

  it.each([
    ["success", "passed", false],
    ["failed", "failed", true],
    ["error", "failed", true],
    ["infrastructure_fail", "failed", true],
    ["timedout", "failed", true],
    ["terminated-unknown", "failed", true],
    ["canceled", "canceled", false],
    ["cancelled", "canceled", false],
  ])("a workflow that is %s reads %s (urgent: %s)", async (value, word, urgent) => {
    const { sent } = await status(workflowGithub, "workflow.status", value);
    expect(sent[0]?.body["title"]).toBe(`Workflow ${word}`);
    expect(sent[0]?.body["is_urgent"] === true).toBe(urgent);
  });

  it.each([
    ["success", "passed", false],
    ["failed", "failed", true],
    ["canceled", "canceled", false],
    ["timedout", "failed", true],
  ])("a job that is %s reads %s (urgent: %s)", async (value, word, urgent) => {
    const { sent } = await status(jobGithub, "job.status", value);
    expect(sent[0]?.body["title"]).toBe(`Job ${word}`);
    expect(sent[0]?.body["is_urgent"] === true).toBe(urgent);
  });

  it.each(["running", "failing", "not_run", "on_hold", "unauthorized", "blocked", "queued", ""])("ignores the status %j", async (value) => {
    const { res, json, sent } = await status(workflowGithub, "workflow.status", value);
    expect(res.status).toBe(202);
    expect(json["ignored"]).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe("CircleCI: events that send nothing", () => {
  it.each(["ping", "workflow-started", "job-started", "approval-requested"])("ignores %s", async (type) => {
    const { res, json, sent } = await send({ type, id: "x", happened_at: "2026-01-01T00:00:00Z" });
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: `Event ${type} is not translated.` });
    expect(sent).toHaveLength(0);
  });

  it("takes the event type from the header when the body has none", async () => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    delete payload["type"];
    expect((await send(payload, { "circleci-event-type": "workflow-completed" })).res.status).toBe(200);
    expect((await send(payload, { "circleci-event-type": "ping" })).res.status).toBe(202);
  });

  it("answers 400 with no type anywhere", async () => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    delete payload["type"];
    expect((await send(payload)).res.status).toBe(400);
  });
});

describe("CircleCI: details", () => {
  it("answers 400 without the workflow or job id or status", async () => {
    for (const [base, path] of [
      [workflowGithub, "workflow.id"],
      [workflowGithub, "workflow.status"],
      [workflowGithub, "workflow"],
      [jobGithub, "job.id"],
      [jobGithub, "job.status"],
      [jobGithub, "job"],
    ] as const) {
      const payload = clone(base) as Record<string, unknown>;
      const keys = path.split(".");
      const last = keys.pop() as string;
      let target = payload;
      for (const key of keys) {
        target = target[key] as Record<string, unknown>;
      }
      delete target[last];
      const { res, sent } = await send(payload);
      expect(res.status).toBe(400);
      expect(sent).toHaveLength(0);
    }
  });

  it("finds the branch in the VCS block, then in the trigger parameters, then as a tag", async () => {
    const viaVcs = await send(workflowGithub);
    expect(viaVcs.sent[0]?.body["message"]).toBe(`webhook-service ${MIDDOT} build-test-deploy ${MIDDOT} main`);

    const viaTrigger = clone(workflowGithub) as Record<string, unknown>;
    delete (viaTrigger["pipeline"] as Record<string, unknown>)["vcs"];
    set(viaTrigger, "pipeline.trigger_parameters", { git: { branch: "release" } });
    expect((await send(viaTrigger)).sent[0]?.body["message"]).toBe(`webhook-service ${MIDDOT} build-test-deploy ${MIDDOT} release`);

    const viaTag = clone(workflowGithub) as Record<string, unknown>;
    set(viaTag, "pipeline.vcs", { tag: "v1.2.3" });
    expect((await send(viaTag)).sent[0]?.body["message"]).toBe(`webhook-service ${MIDDOT} build-test-deploy ${MIDDOT} tag v1.2.3`);

    const none = clone(workflowGithub) as Record<string, unknown>;
    delete (none["pipeline"] as Record<string, unknown>)["vcs"];
    expect((await send(none)).sent[0]?.body["message"]).toBe(`webhook-service ${MIDDOT} build-test-deploy`);
  });

  it("names just the job when the payload has no workflow", async () => {
    const payload = clone(jobGithub) as Record<string, unknown>;
    delete payload["workflow"];
    expect((await send(payload)).sent[0]?.body["message"]).toBe(`webhook-service ${MIDDOT} test ${MIDDOT} main`);
  });

  it("works with no project block", async () => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    delete payload["project"];
    expect((await send(payload)).sent[0]?.body["message"]).toBe(`build-test-deploy ${MIDDOT} main`);
  });

  it("clips a long workflow name inside the message limit", async () => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    set(payload, "workflow.name", "w".repeat(300));
    expect(Array.from(String((await send(payload)).sent[0]?.body["message"])).length).toBe(120);
  });

  it.each([
    ["http", "http://app.circleci.com/pipelines/x"],
    ["another host", "https://evil.example/pipelines/x"],
    ["a lookalike host", "https://circleci.com.evil.example/pipelines/x"],
    ["a missing URL", undefined],
  ])("sends no link for %s", async (_name, url) => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    set(payload, "workflow.url", url);
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });

  it("allows a circleci.com subdomain, including the self-serve app host", async () => {
    const payload = clone(workflowGithub) as Record<string, unknown>;
    set(payload, "workflow.url", "https://circleci.com/workflow/abc");
    expect((await send(payload)).sent[0]?.body["data"]).toEqual({ url: "https://circleci.com/workflow/abc", button_label: "View workflow" });
  });
});
