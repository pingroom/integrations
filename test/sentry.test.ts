/**
 * Sentry fixtures (test/fixtures/sentry):
 *
 * Verbatim from the integration-platform webhook pages (read 2026-11-11):
 *   event_alert.triggered   .../webhooks/issue-alerts/   (the page's payload)
 *   metric_alert.resolved   .../webhooks/metric-alerts/  (the page's payload)
 *   issue.created           .../webhooks/issues/         (the page's payload)
 *
 * Derived from those, because each page shows one example:
 *   issue.resolved          issue.created with action = "resolved", status = "resolved"
 *   metric_alert.critical   metric_alert.resolved with action = "critical" and
 *                           description_title = "Critical: Too many errors"
 *
 * Sentry's own metric-alert sample writes the line break in description_text as
 * a literal backslash and "n"; the translator treats that as a line break.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clone, deliver, set, sha256Hex } from "./helpers";
import eventAlert from "./fixtures/sentry/event_alert.triggered.json";
import issueCreated from "./fixtures/sentry/issue.created.json";
import issueResolved from "./fixtures/sentry/issue.resolved.json";
import metricCritical from "./fixtures/sentry/metric_alert.critical.json";
import metricResolved from "./fixtures/sentry/metric_alert.resolved.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MIDDOT = "\u{B7}";
const REQUEST_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const send = (resource: string, payload: unknown, extra: Record<string, string> = {}) =>
  deliver("sentry", payload, { headers: { "Sentry-Hook-Resource": resource, "Request-ID": REQUEST_ID, ...extra } });

describe("Sentry: exact bodies for the documented payloads", () => {
  const cases: Array<[string, string, unknown, Record<string, unknown>]> = [
    [
      "event_alert triggered",
      "event_alert",
      eventAlert,
      {
        title: "Alert: Very Important Alert!",
        message: `Error ${MIDDOT} ReferenceError: heck is not defined`,
        correlation_id: "sentry:issue:1117540176",
        data: {
          url: "https://sentry.io/organizations/test-org/issues/1117540176/events/e4874d664c3540c1a32eab185f12c5ab/",
          button_label: "View event",
        },
      },
    ],
    [
      "issue created",
      "issue",
      issueCreated,
      {
        title: "PYTHON-Y created",
        message: `Fatal ${MIDDOT} python ${MIDDOT} Error generated with event_id: 495d375a-1df6-45c0-9890-34dae8e1b6a4(Priority: HIGH)`,
        correlation_id: "sentry:issue:1234567890",
        data: { url: "https://example-org.sentry.io/issues/1234567890/", button_label: "View issue" },
      },
    ],
    [
      "issue resolved",
      "issue",
      issueResolved,
      {
        title: "PYTHON-Y resolved",
        message: `Fatal ${MIDDOT} python ${MIDDOT} Error generated with event_id: 495d375a-1df6-45c0-9890-34dae8e1b6a4(Priority: HIGH)`,
        correlation_id: "sentry:issue:1234567890",
        data: { url: "https://example-org.sentry.io/issues/1234567890/", button_label: "View issue" },
      },
    ],
    [
      "metric_alert resolved",
      "metric_alert",
      metricResolved,
      {
        title: "Resolved: Too many errors",
        message: `1000 events in the last 10 minutes ${MIDDOT} bar`,
        correlation_id: "sentry:metric_alert:4",
        data: { url: "https://sentry.io/organizations/baz/alerts/1/", button_label: "View alert" },
      },
    ],
    [
      "metric_alert critical (urgent)",
      "metric_alert",
      metricCritical,
      {
        title: "Critical: Too many errors",
        message: `1000 events in the last 10 minutes ${MIDDOT} bar`,
        correlation_id: "sentry:metric_alert:4",
        is_urgent: true,
        data: { url: "https://sentry.io/organizations/baz/alerts/1/", button_label: "View alert" },
      },
    ],
  ];

  it.each(cases)("%s", async (_name, resource, payload, expected) => {
    const { res, sent } = await send(resource, payload);
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(expected);
    // The Request-ID header is Sentry's per-event identifier.
    expect(sent[0]?.headers.get("idempotency-key")).toBe(`sentry:${REQUEST_ID}`);
  });

  it("is never a live card, and urgent only for a critical metric alert", async () => {
    for (const [, resource, payload, expected] of cases) {
      const { sent } = await send(resource, payload);
      expect("live_status" in (sent[0]?.body ?? {})).toBe(false);
      expect(sent[0]?.body["is_urgent"] === true).toBe(expected["is_urgent"] === true);
    }
  });

  it("hashes the event, object id and state when there is no Request-ID", async () => {
    const alert = await deliver("sentry", eventAlert, { headers: { "Sentry-Hook-Resource": "event_alert" } });
    expect(alert.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["sentry", "event_alert", "e4874d664c3540c1a32eab185f12c5ab", "triggered"])));
    const issue = await deliver("sentry", issueResolved, { headers: { "Sentry-Hook-Resource": "issue" } });
    expect(issue.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["sentry", "issue", "1234567890", "resolved"])));
    const metric = await deliver("sentry", metricCritical, { headers: { "Sentry-Hook-Resource": "metric_alert" } });
    expect(metric.sent[0]?.headers.get("idempotency-key")).toBe(await sha256Hex(JSON.stringify(["sentry", "metric_alert", "4", "critical"])));
  });
});

describe("Sentry: events that send nothing", () => {
  it.each(["installation", "comment", "error", "seer", "preprod_artifact", "something_new"])("ignores the %s resource", async (resource) => {
    const { res, json, sent } = await send(resource, { action: "created", data: {} });
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: `Resource ${resource} is not translated.` });
    expect(sent).toHaveLength(0);
  });

  it.each(["assigned", "archived", "unresolved"])("ignores an issue that was %s", async (action) => {
    const payload = clone(issueCreated) as Record<string, unknown>;
    payload["action"] = action;
    const { res, sent } = await send("issue", payload);
    expect(res.status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("ignores an unknown metric alert action and an issue alert action other than triggered", async () => {
    const metric = clone(metricResolved) as Record<string, unknown>;
    metric["action"] = "acknowledged";
    expect((await send("metric_alert", metric)).res.status).toBe(202);
    const alert = clone(eventAlert) as Record<string, unknown>;
    alert["action"] = "resolved";
    expect((await send("event_alert", alert)).res.status).toBe(202);
  });
});

describe("Sentry: details", () => {
  it("answers 400 without the resource header", async () => {
    const { res } = await deliver("sentry", eventAlert, {});
    expect(res.status).toBe(400);
  });

  it("answers 400 when a field the resource needs is missing", async () => {
    const cases: Array<[string, unknown, (p: Record<string, unknown>) => void]> = [
      ["event_alert", eventAlert, (p) => delete (p["data"] as Record<string, unknown>)["event"]],
      ["event_alert", eventAlert, (p) => {
        delete (p as { data: { event: Record<string, unknown> } }).data.event["issue_id"];
        delete (p as { data: { event: Record<string, unknown> } }).data.event["event_id"];
      }],
      ["issue", issueCreated, (p) => delete (p["data"] as Record<string, unknown>)["issue"]],
      ["issue", issueCreated, (p) => delete (p as { data: { issue: Record<string, unknown> } }).data.issue["id"]],
      ["issue", issueCreated, (p) => delete (p as { data: { issue: Record<string, unknown> } }).data.issue["title"]],
      ["issue", issueCreated, (p) => delete p["action"]],
      ["metric_alert", metricResolved, (p) => delete (p["data"] as Record<string, unknown>)["metric_alert"]],
      ["metric_alert", metricResolved, (p) => delete (p as { data: { metric_alert: Record<string, unknown> } }).data.metric_alert["id"]],
      ["metric_alert", metricResolved, (p) => delete p["action"]],
    ];
    for (const [resource, base, change] of cases) {
      const payload = clone(base) as Record<string, unknown>;
      change(payload);
      const { res, sent } = await send(resource, payload);
      expect(res.status).toBe(400);
      expect(sent).toHaveLength(0);
    }
  });

  it("marks a warning metric alert as not urgent", async () => {
    const payload = clone(metricResolved) as Record<string, unknown>;
    payload["action"] = "warning";
    const { sent } = await send("metric_alert", payload);
    expect("is_urgent" in (sent[0]?.body ?? {})).toBe(false);
  });

  it("builds a metric alert title when Sentry sends no description_title", async () => {
    const payload = clone(metricCritical) as Record<string, unknown>;
    delete (payload["data"] as Record<string, unknown>)["description_title"];
    expect((await send("metric_alert", payload)).sent[0]?.body["title"]).toBe("Critical: Too many errors");
    delete ((payload["data"] as { metric_alert: { alert_rule: Record<string, unknown> } }).metric_alert.alert_rule)["name"];
    expect((await send("metric_alert", payload)).sent[0]?.body["title"]).toBe("Critical: Metric alert");
  });

  it("treats both a real newline and Sentry's escaped one as the end of the first line", async () => {
    for (const separator of ["\n", "\r\n", "\\n"]) {
      const payload = clone(metricResolved) as Record<string, unknown>;
      set(payload, "data.description_text", `1000 events in the last 10 minutes${separator}Filter: level:error`);
      expect((await send("metric_alert", payload)).sent[0]?.body["message"]).toBe(`1000 events in the last 10 minutes ${MIDDOT} bar`);
    }
  });

  it("lists up to three projects", async () => {
    const payload = clone(metricResolved) as Record<string, unknown>;
    set(payload, "data.metric_alert.projects", ["a", "b", "c", "d", 5]);
    expect((await send("metric_alert", payload)).sent[0]?.body["message"]).toBe(`1000 events in the last 10 minutes ${MIDDOT} a, b, c`);
  });

  it("falls back to the event message, and to the event id for the correlation", async () => {
    const payload = clone(eventAlert) as Record<string, unknown>;
    const event = (payload["data"] as { event: Record<string, unknown> }).event;
    delete event["title"];
    event["message"] = "plain message";
    delete event["issue_id"];
    const body = (await send("event_alert", payload)).sent[0]?.body;
    expect(body?.["message"]).toBe(`Error ${MIDDOT} plain message`);
    expect(body?.["correlation_id"]).toBe("sentry:event:e4874d664c3540c1a32eab185f12c5ab");
  });

  it("uses a generic title when the alert rule has no label", async () => {
    const payload = clone(eventAlert) as Record<string, unknown>;
    delete (payload["data"] as Record<string, unknown>)["triggered_rule"];
    expect((await send("event_alert", payload)).sent[0]?.body["title"]).toBe("Issue alert");
  });

  it("clips a long rule name and event title", async () => {
    const payload = clone(eventAlert) as Record<string, unknown>;
    set(payload, "data.triggered_rule", "R".repeat(100));
    set(payload, "data.event.title", "T".repeat(300));
    const body = (await send("event_alert", payload)).sent[0]?.body;
    expect(Array.from(String(body?.["title"])).length).toBe(40);
    expect(Array.from(String(body?.["message"])).length).toBe(120);
  });

  it("accepts any https host, for a self-hosted Sentry", async () => {
    const payload = clone(issueCreated) as Record<string, unknown>;
    set(payload, "data.issue.web_url", "https://sentry.corp.example:9000/organizations/acme/issues/1/");
    expect((await send("issue", payload)).sent[0]?.body["data"]).toEqual({
      url: "https://sentry.corp.example:9000/organizations/acme/issues/1/",
      button_label: "View issue",
    });
  });

  it.each([
    ["http", "http://sentry.io/organizations/x/issues/1/"],
    ["javascript:", "javascript:alert(1)"],
    ["credentials", "https://u:p@sentry.io/x"],
    ["a missing URL", undefined],
  ])("sends no link for %s", async (_name, url) => {
    const payload = clone(issueCreated) as Record<string, unknown>;
    set(payload, "data.issue.web_url", url);
    const { res, sent } = await send("issue", payload);
    expect(res.status).toBe(200);
    expect("data" in (sent[0]?.body ?? {})).toBe(false);
  });
});
