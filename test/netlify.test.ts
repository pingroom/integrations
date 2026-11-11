/**
 * Netlify fixtures (test/fixtures/netlify) are built from the `deploy` object
 * in Netlify's OpenAPI schema (https://open-api.netlify.com/swagger.json, read
 * 2026-11-11). Netlify's deploy-notification page says the body is "a JSON
 * representation of the object relevant to the event" but publishes no example
 * and no list of `state` values, so the building / ready / error states are
 * unverified and the README says so.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import building from "./fixtures/netlify/deploy.building.json";
import errored from "./fixtures/netlify/deploy.error.json";
import ready from "./fixtures/netlify/deploy.ready.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const send = (payload: unknown) => deliver("netlify", payload);
const MIDDOT = "\u{B7}";
const ID = "5d2a7c1e9b3f4a0007c1a2b3";
const ADMIN_LINK = { url: `https://app.netlify.com/sites/my-site/deploys/${ID}`, button_label: "View deploy" };

describe("Netlify: exact bodies", () => {
  const cases: Array<[string, unknown, Record<string, unknown>, string]> = [
    [
      "building (live card starts)",
      building,
      {
        title: "Deploy: my-site",
        correlation_id: `netlify:deploy:${ID}`,
        live_status: { state: "running", message: `Building ${MIDDOT} main ${MIDDOT} production ${MIDDOT} Fix header spacing` },
        data: ADMIN_LINK,
      },
      "building",
    ],
    [
      "ready (card ends done, links the deploy)",
      ready,
      {
        title: "Deploy: my-site",
        correlation_id: `netlify:deploy:${ID}`,
        live_status: { state: "done", message: `Succeeded ${MIDDOT} main ${MIDDOT} production ${MIDDOT} Fix header spacing` },
        data: { url: `https://${ID}--my-site.netlify.app/`, button_label: "View deploy" },
      },
      "ready",
    ],
    [
      "error (card ends failed, urgent, with the error)",
      errored,
      {
        title: "Deploy: my-site",
        correlation_id: `netlify:deploy:${ID}`,
        live_status: { state: "failed", message: `Failed ${MIDDOT} main ${MIDDOT} production ${MIDDOT} Build script returned non-zero exit code: 2` },
        is_urgent: true,
        data: ADMIN_LINK,
      },
      "error",
    ],
  ];

  it.each(cases)("%s", async (_name, payload, expected, state) => {
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    // Netlify documents no delivery id, so the key is a hash.
    expect(sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["netlify", "deploy", ID, state])));
  });

  it("keeps one card for a deploy from start to finish", async () => {
    const ids = new Set<unknown>();
    for (const payload of [building, ready, errored]) {
      ids.add((await send(payload)).sent[0]?.body["correlation_id"]);
    }
    expect([...ids]).toEqual([`netlify:deploy:${ID}`]);
  });
});

describe("Netlify: states that send nothing", () => {
  it.each(["new", "pending_review", "accepted", "rejected", "enqueued", "uploading", "uploaded", "preparing", "prepared", "processing", "processed", "retrying", "deleted", "locked", ""])(
    "ignores the %j state",
    async (state) => {
      const payload = clone(building) as Record<string, unknown>;
      payload["state"] = state;
      const { res, json, sent } = await send(payload);
      expect(res.status).toBe(202);
      expect(json["ignored"]).toBe(true);
      expect(sent).toHaveLength(0);
    },
  );
});

describe("Netlify: details", () => {
  it("answers 400 without an id or a state", async () => {
    for (const key of ["id", "state"]) {
      const payload = clone(building) as Record<string, unknown>;
      delete payload[key];
      expect((await send(payload)).res.status).toBe(400);
    }
  });

  it("falls back to a generic title without a site name", async () => {
    const payload = clone(building) as Record<string, unknown>;
    payload["name"] = null;
    expect((await send(payload)).sent[0]?.body["title"]).toBe("Deploy: Netlify");
  });

  it("uses the deploy title for a failure that has no error message", async () => {
    const payload = clone(errored) as Record<string, unknown>;
    payload["error_message"] = null;
    expect((await send(payload)).sent[0]?.body["live_status"]).toEqual({ state: "failed", message: `Failed ${MIDDOT} main ${MIDDOT} production ${MIDDOT} Fix header spacing` });
  });

  it("clips a long error message inside 120 characters", async () => {
    const payload = clone(errored) as Record<string, unknown>;
    payload["error_message"] = "E".repeat(400);
    const message = String(((await send(payload)).sent[0]?.body["live_status"] as { message: string }).message);
    expect(Array.from(message).length).toBe(120);
  });

  it("falls back to the deploy page when the permalink is not on a Netlify host", async () => {
    const payload = clone(ready) as Record<string, unknown>;
    payload["deploy_ssl_url"] = "https://preview.customer.example/";
    expect((await send(payload)).sent[0]?.body["data"]).toEqual(ADMIN_LINK);
  });

  it("never links the site's own (possibly custom) domain", async () => {
    const payload = clone(ready) as Record<string, unknown>;
    payload["deploy_ssl_url"] = null;
    payload["ssl_url"] = "https://www.customer.example";
    expect((await send(payload)).sent[0]?.body["data"]).toEqual(ADMIN_LINK);
  });

  it.each([
    ["admin_url on another host", "https://evil.example/sites/my-site"],
    ["an http admin_url", "http://app.netlify.com/sites/my-site"],
    ["a missing admin_url", null],
  ])("sends no link for %s when there is no permalink either", async (_name, admin) => {
    const payload = clone(building) as Record<string, unknown>;
    payload["admin_url"] = admin;
    const { res, sent } = await send(payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });

  it("encodes the deploy id in the page URL", async () => {
    const payload = clone(building) as Record<string, unknown>;
    set(payload, "id", "a/b c");
    expect((await send(payload)).sent[0]?.body["data"]).toEqual({ url: "https://app.netlify.com/sites/my-site/deploys/a%2Fb%20c", button_label: "View deploy" });
  });
});
