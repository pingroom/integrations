/// <reference types="vite/client" />
/**
 * The PingRoom side of the contract, checked against every fixture of every
 * provider: whatever a translator produces must be something PingRoom's
 * incoming webhook accepts.
 *
 * Sources for the limits: sdk/src/webhooks.ts (INCOMING_WEBHOOK_FIELDS),
 * laravel TriggerWebhookRequest and PingTextLimits (title 40, message 160
 * public / 120 private), LiveStatusRules (state, message 256, correlation_id
 * 255), the `data.url` and `data.button_label` rules (2048, 26), and
 * WebhookTriggerService (`data` at most 25 keys and 8 KB; Idempotency-Key 1 to
 * 255 characters).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "../src/providers";
import { deliver } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The fields the incoming webhook accepts: INCOMING_WEBHOOK_FIELDS in @pingroom/sdk. */
const ACCEPTED_FIELDS = new Set([
  "title",
  "message",
  "action",
  "emoji",
  "icon",
  "color",
  "sound",
  "data",
  "correlation_id",
  "reply_to",
  "is_urgent",
  "requires_ack",
  "ack_mode",
  "ack_timeout_seconds",
  "live_status",
]);
/** The subset this Worker ever uses. */
const USED_FIELDS = new Set(["title", "message", "data", "correlation_id", "is_urgent", "live_status"]);

const fixtures = import.meta.glob<unknown>("./fixtures/*/*.json", { eager: true, import: "default" });

function headersFor(provider: string, file: string, payload: unknown): Record<string, string> {
  const name = file.replace(/\.json$/, "");
  switch (provider) {
    case "github":
      return { "X-GitHub-Event": name.split(".")[0] ?? "", "X-GitHub-Delivery": "d-1" };
    case "gitlab":
      return { "X-Gitlab-Event": name.startsWith("pipeline") ? "Pipeline Hook" : name.startsWith("merge") ? "Merge Request Hook" : "Deployment Hook" };
    case "sentry":
      return { "Sentry-Hook-Resource": name.split(".")[0] ?? "" };
    case "linear":
      return { "Linear-Event": String((payload as { type: string }).type) };
    default:
      return {};
  }
}

const codePoints = (value: string): number => Array.from(value).length;

const entries = Object.entries(fixtures).map(([path, payload]) => {
  const [, provider, file] = path.match(/^\.\/fixtures\/([^/]+)\/([^/]+)$/) ?? [];
  return { path, provider: provider ?? "", file: file ?? "", payload };
});

describe("fixtures", () => {
  it("cover every provider", () => {
    const covered = new Set(entries.map((entry) => entry.provider));
    expect([...covered].sort()).toEqual([...PROVIDERS.keys()].sort());
    expect(entries.length).toBeGreaterThanOrEqual(40);
  });
});

describe.each(entries)("$path", ({ provider, file, payload }) => {
  it("produces a body PingRoom accepts, or nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { res, json, sent } = await deliver(provider, payload, { headers: headersFor(provider, file, payload) });
    expect([200, 202]).toContain(res.status);
    if (json["ignored"] === true) {
      // A fixture the translator deliberately does not forward (GitHub's ping,
      // a pull request closed without a merge, a run waiting for approval).
      expect(sent).toHaveLength(0);
      return;
    }
    expect(sent).toHaveLength(1);
    const request = sent[0];
    if (request === undefined) {
      return;
    }
    const body = request.body;

    // Only fields the endpoint accepts, and only those this Worker means to use.
    for (const key of Object.keys(body)) {
      expect(ACCEPTED_FIELDS.has(key)).toBe(true);
      expect(USED_FIELDS.has(key)).toBe(true);
    }

    // Text limits, in code points.
    expect(typeof body["title"]).toBe("string");
    expect(codePoints(String(body["title"]))).toBeGreaterThan(0);
    expect(codePoints(String(body["title"]))).toBeLessThanOrEqual(40);
    if ("message" in body) {
      expect(codePoints(String(body["message"]))).toBeGreaterThan(0);
      expect(codePoints(String(body["message"]))).toBeLessThanOrEqual(120);
    }
    for (const text of [body["title"], body["message"], (body["live_status"] as { message?: string } | undefined)?.message]) {
      if (typeof text === "string") {
        expect(text).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/);
        expect(text).toBe(text.trim());
        expect(text).not.toMatch(/\s{2,}/);
        expect(text).not.toMatch(/\]\(/);
      }
    }

    // Correlation id.
    expect(typeof body["correlation_id"]).toBe("string");
    expect(String(body["correlation_id"]).length).toBeGreaterThan(0);
    expect(String(body["correlation_id"]).length).toBeLessThanOrEqual(255);

    // Urgency is a boolean that is only ever true.
    if ("is_urgent" in body) {
      expect(body["is_urgent"]).toBe(true);
    }

    // Link: https, bounded, with a short label, and nothing else in `data`.
    if ("data" in body) {
      const data = body["data"] as Record<string, unknown>;
      expect(Object.keys(data).sort()).toEqual(["button_label", "url"]);
      expect(Object.keys(data).length).toBeLessThanOrEqual(25);
      expect(JSON.stringify(data).length).toBeLessThanOrEqual(8192);
      const url = new URL(String(data["url"]));
      expect(url.protocol).toBe("https:");
      expect(url.username).toBe("");
      expect(String(data["url"]).length).toBeLessThanOrEqual(2048);
      expect(codePoints(String(data["button_label"]))).toBeGreaterThan(0);
      expect(codePoints(String(data["button_label"]))).toBeLessThanOrEqual(26);
    }

    // Live card: state, message, correlation id; and no top-level message.
    if ("live_status" in body) {
      const live = body["live_status"] as { state: string; message?: string };
      expect(["running", "done", "failed"]).toContain(live.state);
      expect(Object.keys(live).every((key) => key === "state" || key === "message")).toBe(true);
      if (live.message !== undefined) {
        expect(codePoints(live.message)).toBeLessThanOrEqual(120);
      }
      expect("message" in body).toBe(false);
    }

    // The request itself.
    expect(request.url).toMatch(/^https:\/\/api\.pingroom\.io\/api\/webhooks\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/);
    expect(request.method).toBe("POST");
    const key = request.headers.get("idempotency-key") ?? "";
    expect(key).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(request.headers.get("user-agent")).toBe("pingroom-integrations/0.1.0");
    expect(request.headers.has("x-pingroom-delivery")).toBe(false);
  });
});
