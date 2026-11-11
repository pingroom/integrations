/**
 * Railway fixtures (test/fixtures/railway):
 *
 * deployment.failed is the example payload from
 * https://docs.railway.com/guides/alerts-crashes-failed-deploys (read
 * 2026-11-11), with the placeholder "..." ids replaced by UUIDs so the
 * deployment id can be checked. deployment.building, .deploying, .success and
 * .crashed are that payload with only `type` (and `severity`) changed.
 * Railway's pages show only "Deployment.failed"; the other type strings are
 * unverified, and the README says so.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import building from "./fixtures/railway/deployment.building.json";
import crashed from "./fixtures/railway/deployment.crashed.json";
import deploying from "./fixtures/railway/deployment.deploying.json";
import failed from "./fixtures/railway/deployment.failed.json";
import success from "./fixtures/railway/deployment.success.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const send = (payload: unknown) => deliver("railway", payload);
const MIDDOT = "\u{B7}";
const DEPLOYMENT = "8107edff-4b8e-44fc-b43a-04566e847a2a";
const CONTEXT = `production ${MIDDOT} my-project ${MIDDOT} main ${MIDDOT} fix: handle null response`;

describe("Railway: exact bodies", () => {
  const cases: Array<[string, unknown, Record<string, unknown>, string, string]> = [
    [
      "Deployment.building (live card starts)",
      building,
      { title: "Deploy: api", correlation_id: `railway:deployment:${DEPLOYMENT}`, live_status: { state: "running", message: `Building ${MIDDOT} ${CONTEXT}` } },
      "Deployment.building",
      "building",
    ],
    [
      "Deployment.deploying (card moves)",
      deploying,
      { title: "Deploy: api", correlation_id: `railway:deployment:${DEPLOYMENT}`, live_status: { state: "running", message: `Deploying ${MIDDOT} ${CONTEXT}` } },
      "Deployment.deploying",
      "deploying",
    ],
    [
      "Deployment.success (card ends done)",
      success,
      { title: "Deploy: api", correlation_id: `railway:deployment:${DEPLOYMENT}`, live_status: { state: "done", message: `Deployed ${MIDDOT} ${CONTEXT}` } },
      "Deployment.success",
      "success",
    ],
    [
      "Deployment.failed (card ends failed, urgent)",
      failed,
      {
        title: "Deploy: api",
        correlation_id: `railway:deployment:${DEPLOYMENT}`,
        live_status: { state: "failed", message: `Failed ${MIDDOT} ${CONTEXT}` },
        is_urgent: true,
      },
      "Deployment.failed",
      "failed",
    ],
    [
      "Deployment.crashed (its own card, urgent)",
      crashed,
      {
        title: "Deploy: api",
        correlation_id: `railway:deployment:${DEPLOYMENT}:crashed`,
        live_status: { state: "failed", message: `Crashed ${MIDDOT} ${CONTEXT}` },
        is_urgent: true,
      },
      "Deployment.crashed",
      "crashed",
    ],
  ];

  it.each(cases)("%s", async (_name, payload, expected, event, state) => {
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    // Railway documents no delivery id, so the key is a hash.
    expect(sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["railway", event, DEPLOYMENT, state])));
  });

  it("never sends a link: the payload carries none", async () => {
    for (const [, payload] of cases) {
      expect("data" in ((await send(payload)).sent[0]?.body ?? {})).toBe(false);
    }
  });

  it("puts a crash on its own card so a card that already ended cannot swallow it", async () => {
    const ended = (await send(success)).sent[0]?.body["correlation_id"];
    const crash = (await send(crashed)).sent[0]?.body["correlation_id"];
    expect(crash).not.toBe(ended);
  });
});

describe("Railway: events that send nothing", () => {
  it.each(["Volume.usage", "Monitor.triggered", "Alert.cpu", "Deployment", "deployment.failed", "Project.created"])("ignores the type %j", async (type) => {
    const payload = clone(failed) as Record<string, unknown>;
    payload["type"] = type;
    const { res, json, sent } = await send(payload);
    expect(res.status).toBe(202);
    expect(json["ignored"]).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it.each(["removed", "removing", "sleeping", "skipped", "needs_approval", "completed", "something_new"])("ignores a Deployment.%s event", async (suffix) => {
    const payload = clone(failed) as Record<string, unknown>;
    payload["type"] = `Deployment.${suffix}`;
    const { res, sent } = await send(payload);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("reads only the type, never details.status, which the docs' own example gets wrong", async () => {
    const payload = clone(failed) as Record<string, unknown>;
    set(payload, "details.status", "SUCCESS");
    const body = (await send(payload)).sent[0]?.body;
    expect((body?.["live_status"] as { state: string }).state).toBe("failed");
    const removed = clone(failed) as Record<string, unknown>;
    removed["type"] = "Deployment.removed";
    set(removed, "details.status", "SUCCESS");
    expect((await send(removed)).res.status).toBe(202);
  });
});

describe("Railway: details", () => {
  it("accepts the type in any letter case", async () => {
    const payload = clone(failed) as Record<string, unknown>;
    payload["type"] = "Deployment.FAILED";
    expect((await send(payload)).res.status).toBe(200);
  });

  it("accepts the other spellings of a good deploy", async () => {
    for (const suffix of ["success", "succeeded", "deployed", "active"]) {
      const payload = clone(failed) as Record<string, unknown>;
      payload["type"] = `Deployment.${suffix}`;
      expect(((await send(payload)).sent[0]?.body["live_status"] as { state: string }).state).toBe("done");
    }
  });

  it("falls back to details.id for the deployment id", async () => {
    const payload = clone(failed) as Record<string, unknown>;
    delete (payload["resource"] as Record<string, unknown>)["deployment"];
    expect((await send(payload)).sent[0]?.body["correlation_id"]).toBe(`railway:deployment:${DEPLOYMENT}`);
  });

  it("answers 400 without a type or any deployment id", async () => {
    const noType = clone(failed) as Record<string, unknown>;
    delete noType["type"];
    expect((await send(noType)).res.status).toBe(400);
    const noId = clone(failed) as Record<string, unknown>;
    delete (noId["resource"] as Record<string, unknown>)["deployment"];
    delete (noId["details"] as Record<string, unknown>)["id"];
    expect((await send(noId)).res.status).toBe(400);
  });

  it("titles the card by service, then project, then a generic name", async () => {
    const noService = clone(failed) as Record<string, unknown>;
    delete (noService["resource"] as Record<string, unknown>)["service"];
    expect((await send(noService)).sent[0]?.body["title"]).toBe("Deploy: my-project");
    const neither = clone(noService) as Record<string, unknown>;
    delete (neither["resource"] as Record<string, unknown>)["project"];
    expect((await send(neither)).sent[0]?.body["title"]).toBe("Deploy: Railway");
  });

  it("flattens a multi-line commit message and clips the whole message", async () => {
    const payload = clone(failed) as Record<string, unknown>;
    set(payload, "details.commitMessage", `first line\n\nsecond ${"x".repeat(300)}`);
    const live = (await send(payload)).sent[0]?.body["live_status"] as { message: string };
    expect(live.message).not.toContain("\n");
    expect(Array.from(live.message).length).toBe(120);
  });

  it("works with no details block at all", async () => {
    const payload = clone(failed) as Record<string, unknown>;
    delete payload["details"];
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect((sent[0]?.body["live_status"] as { message: string }).message).toBe(`Failed ${MIDDOT} production ${MIDDOT} my-project`);
  });
});
