import { check, count, integer, object, quantity, requester, rows, single, type RequestJson } from "./http.js";

export { MetricReadError } from "./http.js";

export type MetricInput = {
  provider: string;
  project: string;
  metric: string;
  token?: string;
};

export type MetricReading = {
  value: number;
  format: "number" | "currency" | "percent" | "unit";
  unit?: string;
  observedAt?: string;
};

type Provider = {
  metrics: readonly string[];
  project: RegExp;
  token?: "bearer" | RegExp;
  read: (project: string, metric: string, request: RequestJson) => Promise<MetricReading>;
};

function utcMidnight(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

// Firebase Analytics and Google Analytics both use the linked GA4 property ID.
// "today" is evaluated in the property's reporting time zone.
const analytics: Provider = {
  metrics: ["active-users", "new-users", "sessions"],
  project: /^[1-9]\d{0,19}$/,
  token: /^ya29\./,
  async read(property, metric, request) {
    const name = (metric === "active-users" || metric === "daily-active-users") ? "activeUsers" : metric === "new-users" ? "newUsers" : "sessions";
    const report = await request(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:runReport`, {
      dateRanges: [{ startDate: "today", endDate: "today" }],
      metrics: [{ name }],
    });
    check(single(report.metricHeaders).name === name);
    return count(single(single(report.rows).metricValues).value);
  },
};

const providers: Record<string, Provider> = {
  revenuecat: {
    metrics: ["active-subscriptions", "mrr", "active-trials"],
    project: /^proj[a-zA-Z0-9]{1,64}$/,
    token: /^atk_/,
    async read(project, metric, request) {
      const data = await request(`https://api.revenuecat.com/v2/projects/${project}/metrics/overview?currency=USD`);
      const item = single(rows(data.metrics).filter(m => m.id === metric.replaceAll("-", "_")));
      const time = integer(item.last_updated_at);
      check(time > 0 && time <= 8.64e15);
      const observedAt = new Date(time).toISOString();
      if (metric === "mrr") {
        check(data.currency === "USD");
        return { value: quantity(item.value), format: "currency", unit: "USD", observedAt };
      }
      return { ...count(item.value), observedAt };
    },
  },
  stripe: {
    // A restricted key belongs to one Stripe account. Never accept an sk_ credential.
    metrics: ["successful-payments"],
    project: /^account$/,
    token: /^rk_(live|test)_/,
    async read(_account, _metric, request) {
      const since = utcMidnight(new Date()) / 1000;
      const params = new URLSearchParams({
        query: `status:"succeeded" AND created>=${since}`,
        limit: "1",
        "expand[]": "total_count",
      });
      // Search is eventually consistent. Never emit a potentially truncated count.
      const result = await request(`https://api.stripe.com/v1/payment_intents/search?${params}`);
      const total = integer(result.total_count);
      check(total < 10_000);
      return count(total);
    },
  },
  firebase: { ...analytics, metrics: ["daily-active-users", "new-users", "sessions"] },
  github: {
    metrics: ["stars", "open-issues", "open-pull-requests"],
    project: /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9._-]{1,100}$/,
    async read(project, metric, request) {
      if (metric === "stars") {
        const repository = await request(`https://api.github.com/repos/${project}`);
        check(repository.private === false && typeof repository.full_name === "string" &&
          repository.full_name.toLowerCase() === project.toLowerCase());
        return count(repository.stargazers_count);
      }
      // GitHub's open_issues_count includes PRs, hence a typed search for each.
      const kind = metric === "open-issues" ? "issue" : "pr";
      const params = new URLSearchParams({ q: `repo:${project} is:open is:${kind}`, per_page: "1" });
      const result = await request(`https://api.github.com/search/issues?${params}`);
      check(result.incomplete_results === false);
      return count(result.total_count);
    },
  },
  supabase: {
    // Management API, analytics_usage_read. No database key or SQL access.
    metrics: ["api-requests"],
    project: /^[a-z0-9]{20}$/,
    token: /^sbp_fc/,
    async read(project, _metric, request) {
      const data = await request(`https://api.supabase.com/v1/projects/${project}/analytics/endpoints/usage.api-requests-count`);
      check(data.error == null);
      return count(single(data.result).count);
    },
  },
  vercel: {
    metrics: ["build-duration"],
    project: /^team_[A-Za-z0-9]{1,64}\/prj_[A-Za-z0-9]{1,64}$/,
    token: "bearer",
    async read(project, _metric, request) {
      const [teamId, projectId] = project.split("/");
      const response = await request(`https://api.vercel.com/v7/deployments?teamId=${teamId}&projectId=${projectId}&state=READY&limit=1`);
      const deployment = single(response.deployments);
      check(deployment.projectId === projectId && deployment.readyState === "READY");
      const start = integer(deployment.buildingAt);
      const end = integer(deployment.ready);
      check(start > 0 && end >= start && end <= 8.64e15);
      return { value: (end - start) / 1000, format: "unit", unit: "s", observedAt: new Date(end).toISOString() };
    },
  },
  sentry: {
    metrics: ["error-events"],
    project: /^[a-z0-9][a-z0-9-]{0,63}\/[1-9]\d{0,19}$/,
    token: "bearer",
    async read(project, _metric, request) {
      const [org, projectId] = project.split("/");
      const params = new URLSearchParams({
        groupBy: "outcome", field: "sum(quantity)", statsPeriod: "24h",
        category: "error", outcome: "accepted", project: projectId!,
      });
      const result = await request(`https://sentry.io/api/0/organizations/${org}/stats_v2/?${params}`);
      const group = single(result.groups);
      check(object(group.by).outcome === "accepted");
      return count(object(group.totals)["sum(quantity)"]);
    },
  },
  cloudflare: {
    // Zone Analytics Read. Adaptive groups can return estimates on high-volume zones.
    metrics: ["requests-today", "bandwidth"],
    project: /^[a-fA-F0-9]{32}$/,
    token: "bearer",
    async read(zoneTag, metric, request) {
      const now = new Date();
      const result = await request("https://api.cloudflare.com/client/v4/graphql", {
        query: `query Traffic($zoneTag: string, $filter: filter) {
          viewer {
            zones(filter: {zoneTag: $zoneTag}) {
              httpRequestsAdaptiveGroups(limit: 1, filter: $filter) {
                count
                sum { edgeResponseBytes }
              }
            }
          }
        }`,
        variables: {
          zoneTag,
          filter: {
            datetime_geq: new Date(utcMidnight(now)).toISOString(),
            datetime_lt: now.toISOString(),
            requestSource: "eyeball",
          },
        },
      });
      check(result.errors == null || (Array.isArray(result.errors) && !result.errors.length));
      const zone = single(object(object(result.data).viewer).zones);
      const traffic = single(zone.httpRequestsAdaptiveGroups);
      if (metric === "requests-today") return count(traffic.count);
      return { value: integer(object(traffic.sum).edgeResponseBytes) / 1_000_000_000, format: "unit", unit: "GB" };
    },
  },
  "google-analytics": analytics,
};

export const supportedMetrics: Record<string, readonly string[]> = Object.freeze(
  Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id, Object.freeze(provider.metrics)])),
);

// Input comes from a trusted binding to a provider-specific, least-privilege grant.
// Token shapes can reject known wrong credentials but cannot prove the granted scopes.
export async function readMetric(input: MetricInput, fetcher: typeof fetch = fetch): Promise<MetricReading> {
  const { provider, project, metric, token } = input;
  check(typeof provider === "string" && Object.hasOwn(providers, provider), "unsupported");
  const source = providers[provider]!;
  check(source.metrics.includes(metric), "unsupported");
  check(typeof project === "string" && source.project.test(project), "invalid_project");
  if (source.token) {
    check(typeof token === "string" && token.length <= 8192 && /^[A-Za-z0-9._~+/-]+=*$/.test(token), "invalid_token");
    if (source.token === "bearer") {
      // Opaque bearer tokens from other providers must never be forwarded here.
      check(!/^(?:prms_|[srp]k_|sbp_|sb_secret_|service_role|[ar]tk_|ya29\.|github_pat_|ghp_)/.test(token), "invalid_token");
    } else {
      check(source.token.test(token), "invalid_token");
    }
  } else {
    check(token === undefined, "invalid_token");
  }
  return source.read(project, metric, requester(fetcher, token));
}
