// Provider errors may contain request headers or customer data. Only these codes leave the reader.
export type Failure = "unsupported" | "invalid_project" | "invalid_token" | "denied" |
  "rate_limited" | "unavailable" | "invalid_response";

export class MetricReadError extends Error {
  constructor(readonly code: Failure) {
    super(code);
    this.name = "MetricReadError";
  }
}

type JsonObject = Record<string, unknown>;

export function check(condition: unknown, code: Failure = "invalid_response"): asserts condition {
  if (!condition) throw new MetricReadError(code);
}

export function object(value: unknown): JsonObject {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
}

export function rows(value: unknown): JsonObject[] {
  check(Array.isArray(value));
  return value.map(object);
}

export function single(value: unknown): JsonObject {
  const items = rows(value);
  check(items.length === 1 && items[0]);
  return items[0];
}

export function quantity(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value) && value >= 0);
  return value;
}

export function integer(value: unknown): number {
  // GA4 counts and some Vercel timestamps are encoded as decimal strings.
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  check(Number.isSafeInteger(value));
  return quantity(value);
}

export function count(value: unknown) {
  return { value: integer(value), format: "number" as const };
}

const MAX_BYTES = 512 * 1024;

async function json(response: Response): Promise<JsonObject> {
  const reader = response.body?.getReader();
  check(reader);
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      check(total <= MAX_BYTES);
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return object(JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    throw new MetricReadError("invalid_response");
  }
}

export type RequestJson = (
  url: string, body?: JsonObject,
) => Promise<JsonObject>;

// Each reader owns the HTTPS origin, route and query. Never accept a URL from a connection.
export function requester(fetcher: typeof fetch, token?: string): RequestJson {
  return async (url, body) => {
    const headers: Record<string, string> = {
      "User-Agent": "PingRoom-Metrics",
      Accept: "application/json",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers["Content-Type"] = "application/json";
    try {
      const response = await fetcher(url, {
        method: body ? "POST" : "GET",
        headers,
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel().catch(() => {});
        // GitHub can report rate limiting as a 403 instead of a 429.
        if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
          throw new MetricReadError("rate_limited");
        }
        if ([401, 403, 404, 410].includes(response.status)) throw new MetricReadError("denied");
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new MetricReadError("invalid_response");
        }
        throw new MetricReadError("unavailable");
      }
      return await json(response);
    } catch (error) {
      if (error instanceof MetricReadError) throw error;
      throw new MetricReadError("unavailable");
    }
  };
}
