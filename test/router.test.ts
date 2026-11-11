import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES } from "../src/body";
import { call, deliver, FORWARD_URL, pingroomOk, ROOM, SECRET, sentCalls, stubPingRoom, WORKER } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ISSUE = {
  action: "opened",
  issue: { number: 1, title: "Broken", html_url: "https://github.com/o/r/issues/1", user: { login: "u" } },
  repository: { full_name: "o/r" },
};
const ISSUE_HEADERS = { "X-GitHub-Event": "issues", "X-GitHub-Delivery": "d-1" };

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").startsWith("application/json");
}

describe("health", () => {
  it.each(["/", "/healthz"])("GET %s answers a small JSON status", async (path) => {
    const fetchMock = stubPingRoom();
    const res = await call(new Request(`${WORKER}${path}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "pingroom-integrations", version: "0.1.0" });
    expect(isJson(res)).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers HEAD", async () => {
    expect((await call(new Request(`${WORKER}/healthz`, { method: "HEAD" }))).status).toBe(200);
  });

  it("refuses POST on the health paths", async () => {
    const res = await call(new Request(`${WORKER}/`, { method: "POST", body: "{}" }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });
});

describe("routing", () => {
  it.each(["nope", "GitHub", "constructor", "__proto__", "toString", "hasOwnProperty", "github%2F", ""])(
    "answers 404 JSON for the unknown provider %j",
    async (name) => {
      const fetchMock = stubPingRoom();
      const res = await call(new Request(`${WORKER}/${name}/${ROOM}/${SECRET}`, { method: "POST", body: "{}" }));
      expect(res.status).toBe(404);
      expect(isJson(res)).toBe(true);
      expect(((await res.json()) as { error: string }).error).toMatch(/unknown_provider|not_found/);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("answers 404 for an unknown provider on GET too", async () => {
    const res = await call(new Request(`${WORKER}/nope/${ROOM}/${SECRET}`));
    expect(res.status).toBe(404);
  });

  it.each([
    ["no credentials", "/github"],
    ["no secret", `/github/${ROOM}`],
    ["an extra segment", `/github/${ROOM}/${SECRET}/extra`],
    ["a trailing slash", `/github/${ROOM}/${SECRET}/`],
    ["a doubled leading slash", `//github/${ROOM}/${SECRET}`],
  ])("answers 404 for %s", async (_name, path) => {
    const fetchMock = stubPingRoom();
    const res = await call(new Request(`${WORKER}${path}`, { method: "POST", body: "{}" }));
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["GET", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"])("refuses %s on a provider route", async (method) => {
    const fetchMock = stubPingRoom();
    const res = await call(new Request(`${WORKER}/github/${ROOM}/${SECRET}`, { method }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("path credentials", () => {
  const bad: Array<[string, string, string]> = [
    ["encoded slash in room", "A%2FB", SECRET],
    ["a dot in room", "AB.CD", SECRET],
    ["an encoded space in room", "AB%20CD", SECRET],
    ["an at sign in room", "ab@evil.com", SECRET],
    ["a colon in room", "evil.com:443", SECRET],
    ["an encoded newline in room", "AB%0ACD", SECRET],
    ["a fullwidth dot in room", "AB\u{FF0E}\u{FF0E}", SECRET],
    ["an over-long room", "A".repeat(65), SECRET],
    ["an empty room", "", SECRET],
    ["an at sign in secret", ROOM, "x@evil.com"],
    ["a dot in secret", ROOM, "ab.cd"],
    ["an encoded percent in secret", ROOM, "ab%25cd"],
    ["an over-long secret", ROOM, "s".repeat(129)],
  ];

  it.each(bad)("rejects %s with 400 and calls nothing", async (_name, room, secret) => {
    const fetchMock = stubPingRoom();
    const res = await call(new Request(`${WORKER}/github/${room}/${secret}`, { method: "POST", body: JSON.stringify(ISSUE), headers: ISSUE_HEADERS }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_path");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["dot segments in the room position", `/github/../${SECRET}/x`],
    ["encoded dot segments in the room position", `/github/%2e%2e/${SECRET}/x`],
    ["dot segments in the secret position", `/github/${ROOM}/..`],
    ["encoded dot segments in the secret position", `/github/${ROOM}/%2e%2e`],
    ["dot segments climbing out of the provider", `/github/../../etc/${ROOM}/${SECRET}`],
  ])("never forwards %s", async (_name, path) => {
    // The URL parser resolves dot segments before the Worker sees the path, so
    // these arrive as some other path. Whatever they become, nothing is sent.
    const fetchMock = stubPingRoom();
    const res = await call(new Request(`${WORKER}${path}`, { method: "POST", body: JSON.stringify(ISSUE), headers: ISSUE_HEADERS }));
    expect([400, 404]).toContain(res.status);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts letters, digits, hyphen and underscore, up to the length bounds", async () => {
    const room = "-Ab_9".repeat(12) + "wxyz"; // 64 characters
    const secret = "s_-9".repeat(32); // 128 characters
    expect(room.length).toBe(64);
    expect(secret.length).toBe(128);
    const { res, sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS, path: `/github/${room}/${secret}` });
    expect(res.status).toBe(200);
    expect(sent[0]?.url).toBe(`https://api.pingroom.io/api/webhooks/${room}/${secret}`);
  });

  it("ignores a query string and fragment, and never forwards them", async () => {
    const { res, sent } = await deliver("github", ISSUE, {
      headers: ISSUE_HEADERS,
      path: `/github/${ROOM}/${SECRET}?evil=https://evil.example&x=1#frag`,
    });
    expect(res.status).toBe(200);
    expect(sent[0]?.url).toBe(FORWARD_URL);
  });
});

describe("the forward URL", () => {
  it("is always the configured origin plus /api/webhooks/{room}/{secret}", async () => {
    const { sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(FORWARD_URL);
    expect(new URL(sent[0]?.url ?? "").origin).toBe("https://api.pingroom.io");
  });

  it("cannot be changed by request headers or body fields", async () => {
    const payload = {
      ...ISSUE,
      url: "https://evil.example/hook",
      destination: "https://evil.example/hook",
      api_base: "https://evil.example",
    };
    const { sent } = await deliver("github", payload, {
      headers: {
        ...ISSUE_HEADERS,
        Host: "evil.example",
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "http",
        Origin: "https://evil.example",
        Referer: "https://evil.example/",
        "X-Pingroom-Api-Base": "https://evil.example",
        "X-Original-URL": "https://evil.example/x",
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(FORWARD_URL);
  });

  it("uses PINGROOM_API_BASE when it is set", async () => {
    const { sent } = await deliver("github", ISSUE, {
      headers: ISSUE_HEADERS,
      env: { PINGROOM_API_BASE: "https://pingroom.internal.example" },
    });
    expect(sent[0]?.url).toBe(`https://pingroom.internal.example/api/webhooks/${ROOM}/${SECRET}`);
  });

  it("accepts a trailing slash on the origin and a blank value", async () => {
    expect((await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { PINGROOM_API_BASE: "https://pingroom.internal.example/" } })).sent[0]?.url).toBe(
      `https://pingroom.internal.example/api/webhooks/${ROOM}/${SECRET}`,
    );
    expect((await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { PINGROOM_API_BASE: "  " } })).sent[0]?.url).toBe(FORWARD_URL);
  });

  it.each(["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000"])("allows plain http on loopback (%s) for local development", async (base) => {
    const { sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { PINGROOM_API_BASE: base } });
    expect(sent[0]?.url).toBe(`${new URL(base).origin}/api/webhooks/${ROOM}/${SECRET}`);
  });

  it.each([
    "http://api.pingroom.io",
    "http://evil.example",
    "https://api.pingroom.io/prefix",
    "https://api.pingroom.io/prefix/",
    "https://user:pw@api.pingroom.io",
    "https://api.pingroom.io?x=1",
    "https://api.pingroom.io#x",
    "ftp://api.pingroom.io",
    "javascript:alert(1)",
    "not a url",
    "api.pingroom.io",
  ])("answers 500 and sends nothing when PINGROOM_API_BASE is %j", async (base) => {
    const { res, json, sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { PINGROOM_API_BASE: base } });
    expect(res.status).toBe(500);
    expect(json["error"]).toBe("misconfigured");
    expect(sent).toHaveLength(0);
  });
});

describe("what is sent to PingRoom", () => {
  it("is a JSON POST with this Worker's own identity", async () => {
    const { sent, fetchMock } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS });
    const request = sent[0];
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.headers.get("accept")).toBe("application/json");
    expect(request?.headers.get("user-agent")).toBe("pingroom-integrations/0.1.0");
    expect(request?.headers.get("idempotency-key")).toBe("github:d-1");
    expect(request?.init.redirect).toBe("manual");
    expect(request?.init.signal).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not look like one of PingRoom's own outgoing webhooks", async () => {
    const { sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS });
    const headers = sent[0]?.headers ?? new Headers();
    expect((headers.get("user-agent") ?? "").startsWith("PingRoom-Webhook/")).toBe(false);
    expect(headers.has("x-pingroom-delivery")).toBe(false);
    expect(headers.has("x-pingroom-signature")).toBe(false);
  });

  it("does not forward the provider's headers", async () => {
    const { sent } = await deliver("github", ISSUE, {
      headers: {
        ...ISSUE_HEADERS,
        Authorization: "Bearer provider-token",
        Cookie: "session=1",
        "X-Hub-Signature-256": "sha256=00",
        "X-PingRoom-Delivery": "spoofed",
        "User-Agent": "PingRoom-Webhook/9.9",
      },
    });
    const headers = sent[0]?.headers ?? new Headers();
    for (const name of ["authorization", "cookie", "x-hub-signature-256", "x-github-event", "x-github-delivery", "x-pingroom-delivery"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("user-agent")).toBe("pingroom-integrations/0.1.0");
  });

  it("is the translated body and nothing else", async () => {
    const { sent } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS });
    expect(sent[0]?.body).toEqual({
      title: "Issue #1 opened",
      message: "o/r \u{B7} Broken \u{B7} by u",
      correlation_id: "github:issue:o/r#1",
      data: { url: "https://github.com/o/r/issues/1", button_label: "View issue" },
    });
  });

  it("falls back to a hashed Idempotency-Key when the provider sends no delivery id", async () => {
    const { sent } = await deliver("github", ISSUE, { headers: { "X-GitHub-Event": "issues" } });
    expect(sent[0]?.headers.get("idempotency-key")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("PingRoom's answer", () => {
  const run = (response: () => Response | Promise<Response>) =>
    deliver("github", ISSUE, { headers: ISSUE_HEADERS }, stubPingRoom(response));

  it("passes a 2xx status and body through", async () => {
    const { res, json } = await run(() => pingroomOk({ notification_id: "abc" }));
    expect(res.status).toBe(200);
    expect(json["notification_id"]).toBe("abc");
    expect(json["success"]).toBe(true);
    expect(isJson(res)).toBe(true);
  });

  it.each([
    [403, { success: false, error: "invalid_secret", message: "Invalid webhook secret" }],
    [403, { success: false, error: "webhook_disabled", message: "Webhook is currently disabled" }],
    [404, { success: false, error: "room_not_found", message: "Room not found" }],
    [409, { success: false, error: "idempotency_conflict", message: "same key, different request" }],
    [410, { success: false, error: "room_abandoned", code: "room_abandoned", message: "gone" }],
    [422, { message: "The message field must not be greater than 120 characters.", errors: { message: ["too long"] } }],
  ])("passes a %i through with its JSON body", async (status, body) => {
    const { res, json } = await run(() => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
    expect(res.status).toBe(status);
    expect(json).toEqual(body);
    expect(isJson(res)).toBe(true);
  });

  it("keeps Retry-After on a 429", async () => {
    const { res, json } = await run(
      () => new Response(JSON.stringify({ success: false, error: "cooldown_active", retry_after: 4 }), { status: 429, headers: { "Retry-After": "4" } }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("4");
    expect(json["error"]).toBe("cooldown_active");
  });

  it("takes Retry-After from the body when the header is missing or not whole seconds", async () => {
    const fromBody = await run(() => new Response(JSON.stringify({ success: false, retry_after: 12 }), { status: 429 }));
    expect(fromBody.res.headers.get("retry-after")).toBe("12");
    const httpDate = await run(
      () => new Response(JSON.stringify({ success: false, retry_after: 9 }), { status: 429, headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" } }),
    );
    expect(httpDate.res.headers.get("retry-after")).toBe("9");
    const neither = await run(() => new Response(JSON.stringify({ success: false }), { status: 429 }));
    expect(neither.res.status).toBe(429);
    expect(neither.res.headers.has("retry-after")).toBe(false);
  });

  it("maps a 5xx to 502 and says what PingRoom answered", async () => {
    const { res, json } = await run(() => new Response(JSON.stringify({ success: false, error: "serialization_conflict" }), { status: 503, headers: { "Retry-After": "2" } }));
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_error");
    expect(json["upstream_status"]).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
  });

  it("maps a network failure to 502", async () => {
    const { res, json } = await run(() => {
      throw new TypeError("fetch failed");
    });
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_unreachable");
  });

  it.each(["TimeoutError", "AbortError"])("maps a %s to 502", async (name) => {
    const { res, json } = await run(() => {
      throw new DOMException("The operation timed out", name);
    });
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_timeout");
  });

  it("does not follow a redirect, and answers 502", async () => {
    const fetchMock = stubPingRoom(() => new Response(null, { status: 307, headers: { Location: "https://evil.example/steal" } }));
    const { res, json } = await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, fetchMock);
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_redirect");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers 502 JSON, not HTML, when PingRoom's reply is an HTML page", async () => {
    const { res, json } = await run(() => new Response("<html><body>Bad gateway</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_invalid_response");
    expect(isJson(res)).toBe(true);
    expect(JSON.stringify(json)).not.toContain("<html");
  });

  it.each([["an array", "[1,2]"], ["a string", '"ok"'], ["null", "null"], ["nothing", ""]])("answers 502 when PingRoom's reply is %s", async (_name, body) => {
    const { res, json } = await run(() => new Response(body, { status: 200 }));
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_invalid_response");
  });

  it("answers 502 when PingRoom's reply is larger than 64 KB", async () => {
    const huge = JSON.stringify({ success: true, pad: "x".repeat(70_000) });
    const { res, json } = await run(() => new Response(huge, { status: 200 }));
    expect(res.status).toBe(502);
    expect(json["error"]).toBe("upstream_invalid_response");
  });
});

describe("request body limits", () => {
  function streamed(chunks: number, chunkBytes: number): { body: ReadableStream<Uint8Array>; pulls: () => number } {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= chunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
    });
    return { body, pulls: () => pulled };
  }

  it("refuses a declared Content-Length over 1 MB without reading the body", async () => {
    const fetchMock = stubPingRoom();
    const { body, pulls } = streamed(10, 262_144);
    const request = new Request(`${WORKER}/github/${ROOM}/${SECRET}`, {
      method: "POST",
      headers: { ...ISSUE_HEADERS, "Content-Length": String(MAX_BODY_BYTES + 1) },
      body,
      duplex: "half",
    } as RequestInit);
    const res = await call(request);
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe("payload_too_large");
    // A ReadableStream pulls once by itself to fill its queue when it is built.
    // The Worker must not read on from there.
    expect(pulls()).toBeLessThanOrEqual(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops reading a chunked body once it passes 1 MB", async () => {
    const fetchMock = stubPingRoom();
    const { body, pulls } = streamed(1000, 262_144);
    const request = new Request(`${WORKER}/github/${ROOM}/${SECRET}`, {
      method: "POST",
      headers: ISSUE_HEADERS,
      body,
      duplex: "half",
    } as RequestInit);
    expect(request.headers.has("content-length")).toBe(false);
    const res = await call(request);
    expect(res.status).toBe(413);
    // 4 chunks of 256 KiB reach exactly 1 MiB; the fifth crosses it. A highWaterMark
    // read-ahead may pull one more. It must not run on towards 1000.
    expect(pulls()).toBeLessThanOrEqual(8);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a body of exactly 1 MiB", async () => {
    const prefix = '{"zen":"';
    const suffix = '"}';
    const raw = prefix + "x".repeat(MAX_BODY_BYTES - prefix.length - suffix.length) + suffix;
    expect(new TextEncoder().encode(raw).byteLength).toBe(MAX_BODY_BYTES);
    const { res, json } = await deliver("github", null, { raw, headers: { "X-GitHub-Event": "ping" } });
    expect(res.status).toBe(200);
    expect(json["ignored"]).toBe(true);
  });

  it("refuses a body of 1 MiB plus one byte", async () => {
    const prefix = '{"zen":"';
    const suffix = '"}';
    const raw = prefix + "x".repeat(MAX_BODY_BYTES - prefix.length - suffix.length + 1) + suffix;
    const { res, sent } = await deliver("github", null, { raw, headers: { "X-GitHub-Event": "ping" } });
    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
  });
});

describe("bad bodies", () => {
  it.each([
    ["empty", ""],
    ["not JSON", "this is not json"],
    ["truncated JSON", '{"action": "opened", '],
    ["a form-encoded body", "payload=%7B%22action%22%3A%22opened%22%7D"],
  ])("answers 400 for a body that is %s", async (_name, raw) => {
    const { res, json, sent } = await deliver("github", null, { raw, headers: ISSUE_HEADERS });
    expect(res.status).toBe(400);
    expect(json["error"]).toBe("invalid_json");
    expect(sent).toHaveLength(0);
  });

  it.each([["an array", "[]"], ["null", "null"], ["a string", '"x"'], ["a number", "5"], ["a boolean", "true"]])(
    "answers 400 for JSON that is %s, not an object",
    async (_name, raw) => {
      const { res, json } = await deliver("github", null, { raw, headers: ISSUE_HEADERS });
      expect(res.status).toBe(400);
      expect(json["error"]).toBe("invalid_json");
    },
  );

  it("answers 400 for bytes that are not valid UTF-8", async () => {
    const { res, json } = await deliver("github", null, { raw: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), headers: ISSUE_HEADERS });
    expect(res.status).toBe(400);
    expect(json["error"]).toBe("invalid_json");
  });

  it("answers 400 when a header the provider needs is missing", async () => {
    const { res, json } = await deliver("github", ISSUE, { headers: {} });
    expect(res.status).toBe(400);
    expect(json["error"]).toBe("invalid_payload");
  });

  it("answers 400 when a field the event needs is missing", async () => {
    const { res, json, sent } = await deliver("github", { action: "opened", repository: { full_name: "o/r" } }, { headers: ISSUE_HEADERS });
    expect(res.status).toBe(400);
    expect(json["error"]).toBe("invalid_payload");
    expect(sent).toHaveLength(0);
  });

  it("does not let a prototype key stand in for a missing field", async () => {
    const raw = '{"action":"opened","__proto__":{"issue":{"number":1,"title":"x"}},"repository":{"full_name":"o/r"}}';
    const { res } = await deliver("github", null, { raw, headers: ISSUE_HEADERS });
    expect(res.status).toBe(400);
  });
});

describe("ignored events", () => {
  it("answers 202 {ignored, reason} and forwards nothing for an event it does not translate", async () => {
    const { res, json, sent } = await deliver("github", { zen: "x" }, { headers: { "X-GitHub-Event": "push" } });
    expect(res.status).toBe(202);
    expect(json).toEqual({ ignored: true, reason: "Event push is not translated." });
    expect(sent).toHaveLength(0);
  });

  it("clips and cleans an event name before echoing it", async () => {
    const { json } = await deliver("github", { zen: "x" }, { headers: { "X-GitHub-Event": `${"e".repeat(300)}` } });
    expect(String(json["reason"]).length).toBeLessThan(100);
  });
});

describe("never throws, never leaks", () => {
  it("answers 500 JSON without detail when something inside fails", async () => {
    const fetchMock = stubPingRoom();
    vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error(`boom ${SECRET}`));
    const res = await call(
      new Request(`${WORKER}/github/${ROOM}/${SECRET}`, { method: "POST", headers: { "X-GitHub-Event": "issues" }, body: JSON.stringify(ISSUE) }),
    );
    expect(res.status).toBe(500);
    expect(isJson(res)).toBe(true);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("boom");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("writes nothing to the console, whatever happens", async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS });
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, stubPingRoom(() => new Response("<html>", { status: 500 })));
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, stubPingRoom(() => {
      throw new Error("down");
    }));
    await deliver("github", null, { raw: "{{", headers: ISSUE_HEADERS });
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { GITHUB_WEBHOOK_SECRET: "s3cret" } });
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("never puts the room code or secret in a response it makes itself", async () => {
    const responses = [
      await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { PINGROOM_API_BASE: "nope" } }),
      await deliver("github", ISSUE, { headers: ISSUE_HEADERS, env: { GITHUB_WEBHOOK_SECRET: "x" } }),
      await deliver("github", null, { raw: "{{", headers: ISSUE_HEADERS }),
      await deliver("github", { zen: "x" }, { headers: { "X-GitHub-Event": "push" } }),
      await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, stubPingRoom(() => new Response("<html>", { status: 502 }))),
      await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, stubPingRoom(() => {
        throw new Error(`could not reach ${FORWARD_URL}`);
      })),
    ];
    for (const { json } of responses) {
      const text = JSON.stringify(json);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ROOM);
    }
  });

  it("marks every response uncacheable and JSON", async () => {
    const responses = [
      (await deliver("github", ISSUE, { headers: ISSUE_HEADERS })).res,
      (await deliver("github", null, { raw: "x", headers: ISSUE_HEADERS })).res,
      (await deliver("github", { zen: "x" }, { headers: { "X-GitHub-Event": "push" } })).res,
      await call(new Request(`${WORKER}/nope/a/b`, { method: "POST" })),
      await call(new Request(`${WORKER}/github/${ROOM}/${SECRET}`, { method: "GET" })),
      await call(new Request(`${WORKER}/`)),
    ];
    for (const res of responses) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(isJson(res)).toBe(true);
    }
  });

  it("only ever makes calls through the fetch it was given, one per delivery", async () => {
    const fetchMock = stubPingRoom();
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, fetchMock);
    await deliver("github", ISSUE, { headers: ISSUE_HEADERS }, fetchMock);
    expect(sentCalls(fetchMock)).toHaveLength(2);
  });
});
