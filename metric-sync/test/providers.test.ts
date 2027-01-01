import { afterEach, describe, expect, it, vi } from "vitest";
import { readMetric, supportedMetrics, type MetricInput } from "../src/providers/index.js";

const github = { provider: "github", project: "example/app", metric: "stars" };
const revenuecat = { provider: "revenuecat", project: "projABC", metric: "mrr", token: "atk_demo" };
const stripe = { provider: "stripe", project: "account", metric: "successful-payments", token: "rk_test_demo" };
const supabase = { provider: "supabase", project: "abcdefghijklmnopqrst", metric: "api-requests", token: "sbp_fcDemo" };
const cloudflare = { provider: "cloudflare", project: "a".repeat(32), metric: "requests-today", token: "zone-read" };
const sentry = { provider: "sentry", project: "example/234", metric: "error-events", token: "org-read" };
const vercel = { provider: "vercel", project: "team_abc/prj_123", metric: "build-duration", token: "deploy-read" };
const report = { provider: "google-analytics", project: "456", metric: "active-users", token: "ya29.demo" };

async function sample(input: MetricInput, body: unknown) {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
  const reading = await readMetric(input, fetcher);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(init?.redirect).toBe("error");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(init?.headers).get("authorization")).toBe(input.token ? `Bearer ${input.token}` : null);
  if (input.token) expect(String(url) + String(init?.body)).not.toContain(input.token);
  return { reading, url: new URL(String(url)), body: init?.body && JSON.parse(String(init.body)) };
}

afterEach(() => { vi.useRealTimers(); });

describe("metric providers", () => {
  it("exposes only registered provider IDs", () => {
    expect(Object.keys(supportedMetrics).sort()).toEqual([
      "cloudflare", "firebase", "github", "google-analytics", "revenuecat",
      "sentry", "stripe", "supabase", "vercel",
    ]);
  });

  it("reads a public star count without credentials and preserves a real zero", async () => {
    const result = await sample(github, { private: false, full_name: "Example/App", stargazers_count: 0 });
    expect(result.url.href).toBe("https://api.github.com/repos/example/app");
    expect(result.reading).toEqual({ value: 0, format: "number" });
  });

  it.each([["open-issues", "issue"], ["open-pull-requests", "pr"]])("filters GitHub %s by type", async (metric, type) => {
    const result = await sample({ ...github, metric }, { incomplete_results: false, total_count: 4, items: [{ body: "private" }] });
    expect(result.url.searchParams.get("q")).toBe(`repo:example/app is:open is:${type}`);
    expect(result.reading).toEqual({ value: 4, format: "number" });
  });

  it.each([
    ["mrr", "mrr", { format: "currency", unit: "USD", value: 100.42 }],
    ["active-trials", "active_trials", { format: "number", value: 12 }],
    ["active-subscriptions", "active_subscriptions", { format: "number", value: 234 }],
  ] as const)("preserves RevenueCat's timestamp for %s and drops unrelated values", async (metric, id, reading) => {
    const observedAt = "2026-01-01T12:00:00.000Z";
    const result = await sample({ ...revenuecat, metric }, {
      currency: "USD", metrics: [{ id: "revenue", value: 999 }, { id, value: reading.value, last_updated_at: Date.parse(observedAt) }],
    });
    expect(result.url.href).toBe("https://api.revenuecat.com/v2/projects/projABC/metrics/overview?currency=USD");
    expect(result.reading).toEqual({ ...reading, observedAt });
  });

  it("counts successful PaymentIntents created since midnight UTC without returning payment details", async () => {
    vi.useFakeTimers().setSystemTime(new Date("2026-12-05T23:05:01Z"));
    const result = await sample(stripe, { total_count: 18, data: [{ customer: "private", client_secret: "private" }] });
    expect(result.url.origin + result.url.pathname).toBe("https://api.stripe.com/v1/payment_intents/search");
    expect(result.url.searchParams.get("query")).toBe(`status:"succeeded" AND created>=${Date.parse("2026-12-05") / 1000}`);
    expect(result.url.searchParams.get("expand[]")).toBe("total_count");
    expect(result.reading).toEqual({ value: 18, format: "number" });
  });

  it.each(["google-analytics", "firebase"])("requests a single GA4 metric for %s", async provider => {
    for (const [metric, name] of Object.entries({ [provider === "firebase" ? "daily-active-users" : "active-users"]: "activeUsers", "new-users": "newUsers", sessions: "sessions" })) {
      const result = await sample({ ...report, provider, metric }, {
        metricHeaders: [{ name }], rows: [{ metricValues: [{ value: "17" }] }],
      });
      expect(result.url.href).toBe("https://analyticsdata.googleapis.com/v1beta/properties/456:runReport");
      expect(result.body).toEqual({ dateRanges: [{ startDate: "today", endDate: "today" }], metrics: [{ name }] });
      expect(result.reading).toEqual({ value: 17, format: "number" });
    }
  });

  it("uses Supabase's usage analytics API without touching customer tables", async () => {
    const result = await sample(supabase, { result: [{ count: 91 }], error: null });
    expect(result.url.href).toBe(`https://api.supabase.com/v1/projects/${supabase.project}/analytics/endpoints/usage.api-requests-count`);
    expect(result.reading).toEqual({ value: 91, format: "number" });
  });

  it("uses the latest ready deployment for the selected Vercel team and project", async () => {
    const end = Date.parse("2026-01-31T21:00:00Z");
    const result = await sample(vercel, {
      deployments: [{ projectId: "prj_123", readyState: "READY", buildingAt: String(end - 5400), ready: end }],
    });
    expect(result.url.href).toBe("https://api.vercel.com/v7/deployments?teamId=team_abc&projectId=prj_123&state=READY&limit=1");
    expect(result.reading).toEqual({ value: 5.4, format: "unit", unit: "s", observedAt: new Date(end).toISOString() });
  });

  it("restricts Sentry accepted error totals to one project and a 24-hour window", async () => {
    const result = await sample(sentry, { groups: [{ by: { outcome: "accepted" }, totals: { "sum(quantity)": 9 } }] });
    expect(result.url.origin + result.url.pathname).toBe("https://sentry.io/api/0/organizations/example/stats_v2/");
    expect(Object.fromEntries(result.url.searchParams)).toEqual({
      project: "234", category: "error", outcome: "accepted", statsPeriod: "24h", groupBy: "outcome", field: "sum(quantity)",
    });
    expect(result.reading).toEqual({ value: 9, format: "number" });
  });

  it("reads only the chosen Cloudflare zone with a fixed request and UTC interval", async () => {
    vi.useFakeTimers().setSystemTime(new Date("2026-11-02T05:06:07Z"));
    const traffic = { httpRequestsAdaptiveGroups: [{ count: 123, sum: { edgeResponseBytes: 1_200_000 } }] };
    const payload = { data: { viewer: { zones: [traffic] } }, errors: null };
    const result = await sample(cloudflare, payload);
    expect(result.url.href).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(result.body.variables).toEqual({
      zoneTag: cloudflare.project, filter: {
        datetime_geq: "2026-11-02T00:00:00.000Z", datetime_lt: "2026-11-02T05:06:07.000Z", requestSource: "eyeball",
      },
    });
    expect(result.reading).toEqual({ format: "number", value: 123 });
    expect((await sample({ ...cloudflare, metric: "bandwidth" }, payload)).reading).toEqual({ format: "unit", unit: "GB", value: 0.0012 });
  });
});

describe("provider boundaries", () => {
  it.each([
    { ...github, provider: "__proto__" }, { ...github, metric: "anything" },
    { ...github, project: "owner/.." }, { ...github, project: "owner/a?x=1" },
    { ...github, token: "github-full" }, { ...revenuecat, token: "sk_demo" },
    { ...revenuecat, token: "rtk_demo" }, { ...stripe, token: "sk_live_demo" },
    { ...supabase, token: "sb_secret_demo" }, { ...supabase, token: "sbp_legacy" },
    { ...vercel, project: "team_x/prj_1&teamId=other" }, { ...sentry, project: "org/-1" },
    { ...cloudflare, token: "one\r\nBad: header" }, { ...report, project: "https://other.example" },
    { ...report, token: undefined }, { ...sentry, token: stripe.token }, { ...vercel, token: supabase.token },
    { ...vercel, token: "prms_" + "a".repeat(64) },
  ])("rejects unsafe input before network access (#%#)", async input => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(readMetric(input, fetcher)).rejects.toMatchObject({ name: "MetricReadError" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [github, { full_name: github.project, private: true, stargazers_count: 3 }],
    [github, { full_name: github.project, private: false, stargazers_count: -1 }],
    [{ ...github, metric: "open-issues" }, { incomplete_results: true, total_count: 0 }],
    [revenuecat, { currency: "EUR", metrics: [{ id: "mrr", value: 8, last_updated_at: 123 }] }],
    [stripe, { total_count: 10_000 }], [supabase, { error: "failed", result: [{ count: 12 }] }],
    [report, { metricHeaders: [{ name: "activeUsers" }], rows: [{ metricValues: [{ value: "" }] }] }],
    [cloudflare, { errors: [{ message: "secret" }], data: {} }], [sentry, { groups: [] }],
    [vercel, { deployments: [{ projectId: "prj_123", readyState: "READY", ready: 21, buildingAt: 23 }] }],
  ] as const)("does not publish invalid or partial data (#%#)", async (input, response) => {
    await expect(readMetric(input, async () => Response.json(response))).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each([[400, "invalid_response"], [401, "denied"], [404, "denied"], [410, "denied"],
    [408, "unavailable"], [429, "rate_limited"], [302, "unavailable"], [500, "unavailable"]] as const)(
    "hides a provider's %i response body", async (status, code) => {
      const failure = readMetric(stripe, async () => new Response("secret", { status }));
      await expect(failure).rejects.toMatchObject({ code, message: code });
    },
  );

  it("distinguishes GitHub's quota from an authorization failure", async () => {
    const failure = readMetric(github, async () => new Response(null, {
      status: 403, headers: { "x-ratelimit-remaining": "0" },
    }));
    await expect(failure).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("hides raw errors, broken JSON and oversized responses", async () => {
    await expect(readMetric(stripe, async () => { throw new Error(stripe.token); })).rejects.toMatchObject({ message: "unavailable" });
    for (const body of ["secret", JSON.stringify({ total_count: 1, padding: "x".repeat(524288) })]) {
      await expect(readMetric(stripe, async () => new Response(body))).rejects.toMatchObject({ message: "invalid_response" });
    }
  });
});
