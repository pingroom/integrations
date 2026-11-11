/**
 * GitLab fixtures (test/fixtures/gitlab):
 *
 * Verbatim from https://docs.gitlab.com/user/project/integrations/webhook_events/
 * (read 2026-11-11, from the page's markdown source):
 *   pipeline.success      the Pipeline events payload example (status "success")
 *   merge_request.open    the Merge request events "complete payload example" (action "open")
 *   deployment.success    the Deployment events payload example (status "success")
 *
 * Derived from those, because the page shows one example per event:
 *   pipeline.running / pipeline.failed   status and detailed_status changed
 *                                        (running also clears finished_at and duration)
 *   merge_request.merge                  action = "merge", state = "merged"
 *   deployment.running / deployment.failed   status changed
 *
 * GitLab's own examples use http:// URLs, so Pings built from them carry no
 * link. The "https instance" tests rewrite those URLs to https.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import deploymentFailed from "./fixtures/gitlab/deployment.failed.json";
import deploymentRunning from "./fixtures/gitlab/deployment.running.json";
import deploymentSuccess from "./fixtures/gitlab/deployment.success.json";
import mrMerge from "./fixtures/gitlab/merge_request.merge.json";
import mrOpen from "./fixtures/gitlab/merge_request.open.json";
import pipelineFailed from "./fixtures/gitlab/pipeline.failed.json";
import pipelineRunning from "./fixtures/gitlab/pipeline.running.json";
import pipelineSuccess from "./fixtures/gitlab/pipeline.success.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MIDDOT = "\u{B7}";
const WEBHOOK_ID = "f5e5f430-f57b-4e6e-9fac-d9128cd7232f";
const PIPELINE = { "X-Gitlab-Event": "Pipeline Hook", "webhook-id": WEBHOOK_ID };
const MERGE_REQUEST = { "X-Gitlab-Event": "Merge Request Hook", "webhook-id": WEBHOOK_ID };
const DEPLOYMENT = { "X-Gitlab-Event": "Deployment Hook", "webhook-id": WEBHOOK_ID };

function send(headers: Record<string, string>, payload: unknown) {
  return deliver("gitlab", payload, { headers });
}

/** The same payload as served by an https instance. */
function https<T>(payload: T): T {
  return JSON.parse(JSON.stringify(payload).replaceAll("http://", "https://")) as T;
}

describe("GitLab: exact bodies for the documented example payloads", () => {
  const cases: Array<[string, Record<string, string>, unknown, Record<string, unknown>]> = [
    [
      "pipeline running (live card starts)",
      PIPELINE,
      pipelineRunning,
      {
        title: "Pipeline #31",
        correlation_id: "gitlab:pipeline:31",
        live_status: { state: "running", message: `Running ${MIDDOT} gitlab-org/gitlab-test ${MIDDOT} master` },
      },
    ],
    [
      "pipeline success (card ends done)",
      PIPELINE,
      pipelineSuccess,
      {
        title: "Pipeline #31",
        correlation_id: "gitlab:pipeline:31",
        live_status: { state: "done", message: `Passed ${MIDDOT} gitlab-org/gitlab-test ${MIDDOT} master ${MIDDOT} 1m 3s` },
      },
    ],
    [
      "pipeline failed (card ends failed, urgent)",
      PIPELINE,
      pipelineFailed,
      {
        title: "Pipeline #31",
        correlation_id: "gitlab:pipeline:31",
        live_status: { state: "failed", message: `Failed ${MIDDOT} gitlab-org/gitlab-test ${MIDDOT} master ${MIDDOT} 1m 3s` },
        is_urgent: true,
      },
    ],
    [
      "merge request opened",
      MERGE_REQUEST,
      mrOpen,
      {
        title: "MR !16 opened",
        message: `flightjs/flight-management ${MIDDOT} Add input validation to booking form ${MIDDOT} by Alex Garcia`,
        correlation_id: "gitlab:mr:flightjs/flight-management!16",
      },
    ],
    [
      "merge request merged",
      MERGE_REQUEST,
      mrMerge,
      {
        title: "MR !16 merged",
        message: `flightjs/flight-management ${MIDDOT} Add input validation to booking form ${MIDDOT} by Alex Garcia`,
        correlation_id: "gitlab:mr:flightjs/flight-management!16",
      },
    ],
    [
      "deployment running (live card starts)",
      DEPLOYMENT,
      deploymentRunning,
      {
        title: "Deploy: staging",
        correlation_id: "gitlab:deployment:15",
        live_status: { state: "running", message: `Deploying ${MIDDOT} root/test-deployment-webhooks ${MIDDOT} 279484c0 ${MIDDOT} Add new file` },
      },
    ],
    [
      "deployment success (card ends done)",
      DEPLOYMENT,
      deploymentSuccess,
      {
        title: "Deploy: staging",
        correlation_id: "gitlab:deployment:15",
        live_status: { state: "done", message: `Deployed ${MIDDOT} root/test-deployment-webhooks ${MIDDOT} 279484c0 ${MIDDOT} Add new file` },
      },
    ],
    [
      "deployment failed (card ends failed, urgent)",
      DEPLOYMENT,
      deploymentFailed,
      {
        title: "Deploy: staging",
        correlation_id: "gitlab:deployment:15",
        live_status: { state: "failed", message: `Failed ${MIDDOT} root/test-deployment-webhooks ${MIDDOT} 279484c0 ${MIDDOT} Add new file` },
        is_urgent: true,
      },
    ],
  ];

  it.each(cases)("%s", async (_name, headers, payload, expected) => {
    const { res, sent } = await send(headers, payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    expect(sent[0]?.headers.get("idempotency-key")).toBe(`gitlab:${WEBHOOK_ID}`);
  });

  it("keeps one correlation id across a pipeline's stages and a deployment's", async () => {
    const pipeline = new Set<unknown>();
    for (const payload of [pipelineRunning, pipelineSuccess, pipelineFailed]) {
      pipeline.add((await send(PIPELINE, payload)).sent[0]?.body["correlation_id"]);
    }
    expect([...pipeline]).toEqual(["gitlab:pipeline:31"]);
    const deployment = new Set<unknown>();
    for (const payload of [deploymentRunning, deploymentSuccess, deploymentFailed]) {
      deployment.add((await send(DEPLOYMENT, payload)).sent[0]?.body["correlation_id"]);
    }
    expect([...deployment]).toEqual(["gitlab:deployment:15"]);
  });
});

describe("GitLab: an https instance gets links", () => {
  it("links a pipeline to its page", async () => {
    const { sent } = await send(PIPELINE, https(pipelineSuccess));
    expect(sent[0]?.body["data"]).toEqual({ url: "https://example.com/gitlab-org/gitlab-test/-/pipelines/31", button_label: "View pipeline" });
  });

  it("builds the pipeline link from the project URL when the payload has no url", async () => {
    const payload = https(pipelineSuccess) as Record<string, unknown>;
    delete (payload["object_attributes"] as Record<string, unknown>)["url"];
    const { sent } = await send(PIPELINE, payload);
    expect(sent[0]?.body["data"]).toEqual({ url: "https://192.168.64.1:3005/gitlab-org/gitlab-test/-/pipelines/31", button_label: "View pipeline" });
  });

  it("links a merge request", async () => {
    const { sent } = await send(MERGE_REQUEST, https(mrOpen));
    expect(sent[0]?.body["data"]).toEqual({
      url: "https://gitlab.example.com/flightjs/flight-management/-/merge_requests/16",
      button_label: "View MR",
    });
  });

  it("links a deployment to its job, or to its commit when it has no job", async () => {
    const job = await send(DEPLOYMENT, https(deploymentSuccess));
    expect(job.sent[0]?.body["data"]).toEqual({ url: "https://10.126.0.2:3000/root/test-deployment-webhooks/-/jobs/796", button_label: "View job" });
    const payload = https(deploymentSuccess) as Record<string, unknown>;
    payload["deployable_url"] = null;
    const commit = await send(DEPLOYMENT, payload);
    expect(commit.sent[0]?.body["data"]).toEqual({
      url: "https://10.126.0.2:3000/root/test-deployment-webhooks/-/commit/279484c09fbe69ededfced8c1bb6e6d24616b468",
      button_label: "View commit",
    });
  });

  it("accepts any https host, including a port, for a self-managed instance", async () => {
    const payload = clone(mrOpen) as Record<string, unknown>;
    set(payload, "object_attributes.url", "https://git.corp.example:8443/g/p/-/merge_requests/16");
    expect((await send(MERGE_REQUEST, payload)).sent[0]?.body["data"]).toEqual({
      url: "https://git.corp.example:8443/g/p/-/merge_requests/16",
      button_label: "View MR",
    });
  });

  it.each([
    ["http", "http://git.corp.example/g/p/-/merge_requests/16"],
    ["javascript:", "javascript:alert(1)"],
    ["a data URL", "data:text/html,hi"],
    ["credentials in the URL", "https://user:pw@git.corp.example/x"],
    ["a non-string", 7],
    ["nothing", null],
  ])("sends no link for %s", async (_name, url) => {
    const payload = clone(mrOpen) as Record<string, unknown>;
    set(payload, "object_attributes.url", url);
    const { res, sent } = await send(MERGE_REQUEST, payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });
});

describe("GitLab: pipelines", () => {
  async function pipeline(status: string, change: (payload: Record<string, unknown>) => void = () => undefined) {
    const payload = clone(pipelineSuccess) as Record<string, unknown>;
    set(payload, "object_attributes.status", status);
    change(payload);
    return send(PIPELINE, payload);
  }

  it.each([
    ["created", "running", "Pending", false],
    ["waiting_for_resource", "running", "Pending", false],
    ["preparing", "running", "Pending", false],
    ["waiting_for_callback", "running", "Pending", false],
    ["pending", "running", "Pending", false],
    ["running", "running", "Running", false],
    ["success", "done", "Passed", false],
    ["failed", "failed", "Failed", true],
    ["canceled", "failed", "Canceled", false],
  ])("a %s pipeline is a %s card reading %s (urgent: %s)", async (status, state, word, urgent) => {
    const { sent } = await pipeline(status);
    const live = sent[0]?.body["live_status"] as { state: string; message: string };
    expect(live.state).toBe(state);
    expect(live.message.startsWith(word)).toBe(true);
    expect(sent[0]?.body["is_urgent"] === true).toBe(urgent);
  });

  it.each(["skipped", "manual", "scheduled", "canceling", "something_new"])("ignores a %s pipeline", async (status) => {
    const { res, json, sent } = await pipeline(status);
    expect(res.status).toBe(202);
    expect(json["ignored"]).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("only adds the duration once the pipeline has finished", async () => {
    const running = (await pipeline("running")).sent[0]?.body["live_status"] as { message: string };
    expect(running.message).toBe(`Running ${MIDDOT} gitlab-org/gitlab-test ${MIDDOT} master`);
    const noDuration = (await pipeline("success", (p) => set(p, "object_attributes.duration", null))).sent[0]?.body["live_status"] as { message: string };
    expect(noDuration.message).toBe(`Passed ${MIDDOT} gitlab-org/gitlab-test ${MIDDOT} master`);
  });

  it("works without a project block", async () => {
    const { res, sent } = await pipeline("success", (p) => delete p["project"]);
    expect(res.status).toBe(200);
    expect((sent[0]?.body["live_status"] as { message: string }).message).toBe(`Passed ${MIDDOT} master ${MIDDOT} 1m 3s`);
  });

  it("answers 400 without an id or a status", async () => {
    for (const change of [
      (p: Record<string, unknown>) => delete (p["object_attributes"] as Record<string, unknown>)["id"],
      (p: Record<string, unknown>) => delete (p["object_attributes"] as Record<string, unknown>)["status"],
      (p: Record<string, unknown>) => delete p["object_attributes"],
    ]) {
      const payload = clone(pipelineSuccess) as Record<string, unknown>;
      change(payload);
      const { res, sent } = await send(PIPELINE, payload);
      expect(res.status).toBe(400);
      expect(sent).toHaveLength(0);
    }
  });
});

describe("GitLab: merge requests and deployments", () => {
  it.each(["update", "close", "reopen", "approval", "approved", "unapproval", "unapproved"])("ignores a merge request %s", async (action) => {
    const payload = clone(mrOpen) as Record<string, unknown>;
    set(payload, "object_attributes.action", action);
    const { res, json, sent } = await send(MERGE_REQUEST, payload);
    expect(res.status).toBe(202);
    expect(json["ignored"]).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("falls back to the user's username, and drops the author when there is none", async () => {
    const named = clone(mrOpen) as Record<string, unknown>;
    set(named, "user.name", "");
    expect((await send(MERGE_REQUEST, named)).sent[0]?.body["message"]).toBe(`flightjs/flight-management ${MIDDOT} Add input validation to booking form ${MIDDOT} by agarcia`);
    const anonymous = clone(mrOpen) as Record<string, unknown>;
    delete anonymous["user"];
    expect((await send(MERGE_REQUEST, anonymous)).sent[0]?.body["message"]).toBe(`flightjs/flight-management ${MIDDOT} Add input validation to booking form`);
  });

  it("answers 400 for a merge request without an iid, a title, an action or a project", async () => {
    for (const change of [
      (p: Record<string, unknown>) => delete (p["object_attributes"] as Record<string, unknown>)["iid"],
      (p: Record<string, unknown>) => delete (p["object_attributes"] as Record<string, unknown>)["title"],
      (p: Record<string, unknown>) => delete (p["object_attributes"] as Record<string, unknown>)["action"],
      (p: Record<string, unknown>) => delete p["project"],
    ]) {
      const payload = clone(mrOpen) as Record<string, unknown>;
      change(payload);
      expect((await send(MERGE_REQUEST, payload)).res.status).toBe(400);
    }
  });

  it.each([
    ["running", "running", false],
    ["success", "done", false],
    ["failed", "failed", true],
    ["canceled", "failed", false],
  ])("a %s deployment is a %s card (urgent: %s)", async (status, state, urgent) => {
    const payload = clone(deploymentSuccess) as Record<string, unknown>;
    payload["status"] = status;
    const { sent } = await send(DEPLOYMENT, payload);
    expect((sent[0]?.body["live_status"] as { state: string }).state).toBe(state);
    expect(sent[0]?.body["is_urgent"] === true).toBe(urgent);
  });

  it.each(["blocked", "approved", "rejected", "created"])("ignores a %s deployment", async (status) => {
    const payload = clone(deploymentSuccess) as Record<string, unknown>;
    payload["status"] = status;
    const { res, sent } = await send(DEPLOYMENT, payload);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("answers 400 for a deployment without an id, status or environment", async () => {
    for (const key of ["deployment_id", "status", "environment"]) {
      const payload = clone(deploymentSuccess) as Record<string, unknown>;
      delete payload[key];
      expect((await send(DEPLOYMENT, payload)).res.status).toBe(400);
    }
  });

  it("clips a long environment name inside the 40 character title", async () => {
    const payload = clone(deploymentSuccess) as Record<string, unknown>;
    payload["environment"] = "review/".concat("x".repeat(80));
    const title = String((await send(DEPLOYMENT, payload)).sent[0]?.body["title"]);
    expect(Array.from(title).length).toBe(40);
  });
});

describe("GitLab: events and headers", () => {
  it.each([
    ["Push Hook", "push"],
    ["Tag Push Hook", "tag_push"],
    ["Issue Hook", "issue"],
    ["Job Hook", "build"],
    ["Note Hook", "note"],
    ["Release Hook", "release"],
    ["System Hook", "repository_update"],
  ])("ignores %s", async (header, kind) => {
    const { res, json, sent } = await send({ "X-Gitlab-Event": header }, { object_kind: kind });
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: `Event ${header} is not translated.` });
    expect(sent).toHaveLength(0);
  });

  it("falls back to object_kind when the event header is missing", async () => {
    const { res, sent } = await send({}, pipelineSuccess);
    expect(res.status).toBe(200);
    expect(sent[0]?.body["correlation_id"]).toBe("gitlab:pipeline:31");
  });

  it("answers 400 with neither the header nor object_kind", async () => {
    const { res } = await send({}, { object_attributes: { id: 1, status: "success" } });
    expect(res.status).toBe(400);
  });

  it("uses the older Idempotency-Key header when there is no webhook-id", async () => {
    const { sent } = await send({ "X-Gitlab-Event": "Pipeline Hook", "Idempotency-Key": "legacy-key-1" }, pipelineSuccess);
    expect(sent[0]?.headers.get("idempotency-key")).toBe("gitlab:legacy-key-1");
  });

  it("hashes provider, event, object id and state when the delivery has no id", async () => {
    const { sent } = await send({ "X-Gitlab-Event": "Pipeline Hook" }, pipelineSuccess);
    expect(sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["gitlab", "pipeline", "31", "success"])));
    const mr = await send({ "X-Gitlab-Event": "Merge Request Hook" }, mrOpen);
    expect(mr.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["gitlab", "merge_request.open", "flightjs/flight-management!16", "open"])));
  });
});
