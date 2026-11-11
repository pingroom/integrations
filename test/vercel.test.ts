/**
 * Vercel fixtures (test/fixtures/vercel) are built from the field tables in
 * https://vercel.com/docs/webhooks/webhooks-api (read 2026-11-11), which
 * publishes the fields of each event but no example JSON. Each one carries the
 * documented envelope { id, type, createdAt, payload, region } and the
 * documented payload keys for its event type.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import canceled from "./fixtures/vercel/deployment.canceled.json";
import created from "./fixtures/vercel/deployment.created.json";
import errored from "./fixtures/vercel/deployment.error.json";
import succeeded from "./fixtures/vercel/deployment.succeeded.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const send = (payload: unknown) => deliver("vercel", payload);

describe("Vercel: exact bodies", () => {
  const cases: Array<[string, unknown, Record<string, unknown>, string]> = [
    [
      "deployment.created (live card starts)",
      created,
      {
        title: "Deploy: my-app",
        correlation_id: "vercel:deployment:dpl_8hGxKq2LpN4w",
        live_status: { state: "running", message: "Deployment started \u{B7} production" },
        data: { url: "https://vercel.com/acme/my-app/8hGxKq2LpN4w", button_label: "View deployment" },
      },
      "vercel:evt_deployment_created_01",
    ],
    [
      "deployment.succeeded (card ends done)",
      succeeded,
      {
        title: "Deploy: my-app",
        correlation_id: "vercel:deployment:dpl_8hGxKq2LpN4w",
        live_status: { state: "done", message: "Deployed \u{B7} production" },
        data: { url: "https://vercel.com/acme/my-app/8hGxKq2LpN4w", button_label: "View deployment" },
      },
      "vercel:evt_deployment_succeeded_01",
    ],
    [
      "deployment.error (card ends failed, urgent)",
      errored,
      {
        title: "Deploy: my-app",
        correlation_id: "vercel:deployment:dpl_3mTrVb7YcD9s",
        live_status: { state: "failed", message: "Deployment failed \u{B7} production" },
        is_urgent: true,
        data: { url: "https://vercel.com/acme/my-app/3mTrVb7YcD9s", button_label: "View deployment" },
      },
      "vercel:evt_deployment_error_01",
    ],
    [
      "deployment.canceled (card ends failed, not urgent; null target)",
      canceled,
      {
        title: "Deploy: my-app",
        correlation_id: "vercel:deployment:dpl_5nWqXe1ZfH6u",
        live_status: { state: "failed", message: "Deployment canceled" },
        data: { url: "https://vercel.com/acme/my-app/5nWqXe1ZfH6u", button_label: "View deployment" },
      },
      "vercel:evt_deployment_canceled_01",
    ],
  ];

  it.each(cases)("%s", async (_name, payload, expected, key) => {
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    // The envelope's own id is Vercel's delivery id.
    expect(sent[0]?.headers.get("idempotency-key")).toBe(key);
  });

  it("is a live card every time, and urgent only on error", async () => {
    for (const [, payload, expected] of cases) {
      const { sent } = await send(payload);
      expect("live_status" in (sent[0]?.body ?? {})).toBe(true);
      expect(sent[0]?.body["is_urgent"] === true).toBe(expected["is_urgent"] === true);
    }
  });

  it("keeps one card for a deployment from start to finish", async () => {
    const created1 = (await send(created)).sent[0]?.body["correlation_id"];
    const succeeded1 = (await send(succeeded)).sent[0]?.body["correlation_id"];
    expect(created1).toBe(succeeded1);
  });
});

describe("Vercel: other events send nothing", () => {
  it.each([
    "deployment.promoted",
    "deployment.ready",
    "deployment.rollback",
    "deployment.cleanup",
    "project.created",
    "domain.created",
    "alerts.triggered",
    "deployment",
    "deployment-ready",
    "marketplace.invoice.paid",
  ])("ignores %s", async (type) => {
    const payload = clone(created) as Record<string, unknown>;
    payload["type"] = type;
    const { res, json, sent } = await send(payload);
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: `Event ${type} is not translated.` });
    expect(sent).toHaveLength(0);
  });
});

describe("Vercel: details", () => {
  it("answers 400 without a type, a payload or a deployment id", async () => {
    for (const change of [
      (p: Record<string, unknown>) => delete p["type"],
      (p: Record<string, unknown>) => delete p["payload"],
      (p: Record<string, unknown>) => set(p, "payload.deployment", {}),
      (p: Record<string, unknown>) => set(p, "payload.deployment.id", ""),
      (p: Record<string, unknown>) => set(p, "payload.deployment.id", { not: "a string" }),
    ]) {
      const payload = clone(created) as Record<string, unknown>;
      change(payload);
      const { res, sent } = await send(payload);
      expect(res.status).toBe(400);
      expect(sent).toHaveLength(0);
    }
  });

  it("falls back to a generic title when the project has no name", async () => {
    const payload = clone(created) as Record<string, unknown>;
    delete (payload["payload"] as { deployment: Record<string, unknown> }).deployment["name"];
    expect((await send(payload)).sent[0]?.body["title"]).toBe("Deploy: Vercel");
  });

  it("clips a long project name inside 40 characters", async () => {
    const payload = clone(created) as Record<string, unknown>;
    set(payload, "payload.deployment.name", "p".repeat(100));
    expect(Array.from(String((await send(payload)).sent[0]?.body["title"])).length).toBe(40);
  });

  it("names the target when there is one", async () => {
    for (const target of ["production", "staging"]) {
      const payload = clone(created) as Record<string, unknown>;
      set(payload, "payload.target", target);
      expect((await send(payload)).sent[0]?.body["live_status"]).toEqual({ state: "running", message: `Deployment started \u{B7} ${target}` });
    }
  });

  it.each([
    ["http", "http://vercel.com/acme/my-app/8h"],
    ["another host", "https://evil.example/acme/my-app/8h"],
    ["a lookalike host", "https://vercel.com.evil.example/acme"],
    ["a bare deployment URL", "my-app-4kq9x2l-acme.vercel.app"],
    ["a missing link", undefined],
  ])("sends no link for %s", async (_name, url) => {
    const payload = clone(created) as Record<string, unknown>;
    set(payload, "payload.links.deployment", url);
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });

  it("allows a vercel.com subdomain", async () => {
    const payload = clone(created) as Record<string, unknown>;
    set(payload, "payload.links.deployment", "https://app.vercel.com/acme/my-app/8h");
    expect((await send(payload)).sent[0]?.body["data"]).toEqual({ url: "https://app.vercel.com/acme/my-app/8h", button_label: "View deployment" });
  });

  it("hashes the event, deployment and type when the envelope has no id", async () => {
    const payload = clone(created) as Record<string, unknown>;
    delete payload["id"];
    const { sent } = await send(payload);
    expect(sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["vercel", "deployment.created", "dpl_8hGxKq2LpN4w", "deployment.created"])));
  });
});
