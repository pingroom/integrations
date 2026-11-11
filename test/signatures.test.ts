/**
 * Signature verification, provider by provider.
 *
 * Two layers. First, each provider's `verify` against known-answer vectors
 * (the ones the providers publish, or ones computed with Python's hmac and
 * hashlib, which share no code with this project) and against every way a
 * check can go wrong. Second, the whole Worker: a configured secret turns a
 * missing or wrong signature into a 401 with nothing forwarded.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { circleci } from "../src/providers/circleci";
import { github } from "../src/providers/github";
import { gitlab } from "../src/providers/gitlab";
import { linear } from "../src/providers/linear";
import { netlify } from "../src/providers/netlify";
import { railway } from "../src/providers/railway";
import { sentry } from "../src/providers/sentry";
import { vercel } from "../src/providers/vercel";
import type { Env, Provider, RequestContext, Verification } from "../src/types";
import issueOpened from "./fixtures/github/issues.opened.json";
import pipelineRunning from "./fixtures/gitlab/pipeline.running.json";
import commentCreate from "./fixtures/linear/comment.create.json";
import deployBuilding from "./fixtures/netlify/deploy.building.json";
import railwayBuilding from "./fixtures/railway/deployment.building.json";
import eventAlert from "./fixtures/sentry/event_alert.triggered.json";
import vercelCreated from "./fixtures/vercel/deployment.created.json";
import workflowCompleted from "./fixtures/circleci/workflow-completed.github.json";
import { base64, base64Url, bytes, deliver, hmacHex, sha256Hex, stubPingRoom } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function ctx(provider: Provider, init: { headers?: Record<string, string>; body?: string; env?: Env; nowMs?: number }): Promise<Verification> {
  const context: RequestContext = {
    headers: new Headers(init.headers),
    rawBody: bytes(init.body ?? "{}"),
    env: init.env ?? {},
    nowMs: init.nowMs ?? Date.now(),
  };
  return provider.verify(context);
}

const BODY = '{"hello":"world"}';

describe("GitHub (X-Hub-Signature-256)", () => {
  // The example on https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
  const SECRET = "It's a Secret to Everybody";
  const SIG = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
  const env = { GITHUB_WEBHOOK_SECRET: SECRET };

  it("verifies the documented example", async () => {
    expect(await ctx(github, { env, body: "Hello, World!", headers: { "X-Hub-Signature-256": SIG } })).toBe("verified");
  });

  it("is not configured without a secret, or with an empty one", async () => {
    expect(await ctx(github, { body: "Hello, World!" })).toBe("not_configured");
    expect(await ctx(github, { body: "Hello, World!", env: { GITHUB_WEBHOOK_SECRET: "" } })).toBe("not_configured");
  });

  it.each([
    ["a missing header", {}],
    ["a header without the sha256= prefix", { "X-Hub-Signature-256": SIG.slice(7) }],
    ["a sha1= value", { "X-Hub-Signature-256": "sha1=757107ea0eb2509fc211221cce984b8a37570b6d" }],
    ["the legacy header only", { "X-Hub-Signature": "sha1=757107ea0eb2509fc211221cce984b8a37570b6d" }],
    ["a wrong digest", { "X-Hub-Signature-256": `sha256=${"0".repeat(64)}` }],
    ["a truncated digest", { "X-Hub-Signature-256": SIG.slice(0, -2) }],
    ["a non-hex digest", { "X-Hub-Signature-256": `sha256=${"z".repeat(64)}` }],
    ["an empty digest", { "X-Hub-Signature-256": "sha256=" }],
  ])("fails with %s", async (_name, headers) => {
    expect(await ctx(github, { env, body: "Hello, World!", headers })).toBe("failed");
  });

  it("fails when the body changes by one byte, or only in whitespace", async () => {
    expect(await ctx(github, { env, body: "Hello, World?", headers: { "X-Hub-Signature-256": SIG } })).toBe("failed");
    expect(await ctx(github, { env, body: "Hello, World! ", headers: { "X-Hub-Signature-256": SIG } })).toBe("failed");
  });

  it("fails under another secret", async () => {
    expect(await ctx(github, { env: { GITHUB_WEBHOOK_SECRET: "other" }, body: "Hello, World!", headers: { "X-Hub-Signature-256": SIG } })).toBe("failed");
  });
});

describe("Vercel (x-vercel-signature, HMAC-SHA1)", () => {
  const env = { VERCEL_WEBHOOK_SECRET: "vercel-secret" };
  const SIG = "b3346e836ad7c99d0052f840358006658b124eb3";

  it("verifies a known SHA-1 vector", async () => {
    expect(await ctx(vercel, { env, body: BODY, headers: { "x-vercel-signature": SIG } })).toBe("verified");
  });

  it("is not configured without a secret", async () => {
    expect(await ctx(vercel, { body: BODY })).toBe("not_configured");
  });

  it("fails on a missing, wrong, truncated or SHA-256-length signature", async () => {
    expect(await ctx(vercel, { env, body: BODY })).toBe("failed");
    expect(await ctx(vercel, { env, body: BODY, headers: { "x-vercel-signature": "0".repeat(40) } })).toBe("failed");
    expect(await ctx(vercel, { env, body: BODY, headers: { "x-vercel-signature": SIG.slice(0, 38) } })).toBe("failed");
    const sha256 = await hmacHex("SHA-256", "vercel-secret", BODY);
    expect(await ctx(vercel, { env, body: BODY, headers: { "x-vercel-signature": sha256 } })).toBe("failed");
  });

  it("fails when the body changes", async () => {
    expect(await ctx(vercel, { env, body: `${BODY} `, headers: { "x-vercel-signature": SIG } })).toBe("failed");
  });
});

describe("Sentry (Sentry-Hook-Signature, HMAC-SHA256 under the Client Secret)", () => {
  const env = { SENTRY_WEBHOOK_SECRET: "sentry-client-secret" };
  const SIG = "260a4d82492e6b461de6cf495547862f065012f82fd3d1e66dc1e2498054d262";

  it("verifies a known vector", async () => {
    expect(await ctx(sentry, { env, body: BODY, headers: { "Sentry-Hook-Signature": SIG } })).toBe("verified");
  });

  it("is not configured without a secret", async () => {
    expect(await ctx(sentry, { body: BODY })).toBe("not_configured");
  });

  it("fails on a missing, wrong or tampered signature", async () => {
    expect(await ctx(sentry, { env, body: BODY })).toBe("failed");
    expect(await ctx(sentry, { env, body: BODY, headers: { "Sentry-Hook-Signature": "f".repeat(64) } })).toBe("failed");
    expect(await ctx(sentry, { env, body: `${BODY}\n`, headers: { "Sentry-Hook-Signature": SIG } })).toBe("failed");
    expect(await ctx(sentry, { env: { SENTRY_WEBHOOK_SECRET: "x" }, body: BODY, headers: { "Sentry-Hook-Signature": SIG } })).toBe("failed");
  });
});

describe("CircleCI (circleci-signature v1=<hex>)", () => {
  // The three vectors on https://circleci.com/docs/guides/integration/outbound-webhooks/
  it.each([
    ["hello world", "secret", "734cc62f32841568f45715aeb9f4d7891324e6d948e4c6c60c0621cdac48623a"],
    ["lalala", "another-secret", "daa220016c8f29a8b214fbfc3671aeec2145cfb1e6790184ffb38b6d0425fa00"],
    ["an-important-request-payload", "hunter123", "9be2242094a9a8c00c64306f382a7f9d691de910b4a266f67bd314ef18ac49fa"],
  ])("verifies the documented vector for %j", async (body, secret, signature) => {
    expect(await ctx(circleci, { env: { CIRCLECI_WEBHOOK_SECRET: secret }, body, headers: { "circleci-signature": `v1=${signature}` } })).toBe("verified");
  });

  const env = { CIRCLECI_WEBHOOK_SECRET: "secret" };
  const GOOD = "734cc62f32841568f45715aeb9f4d7891324e6d948e4c6c60c0621cdac48623a";

  it("is not configured without a secret", async () => {
    expect(await ctx(circleci, { body: "hello world" })).toBe("not_configured");
  });

  it("reads v1 out of a list of versions, in any position", async () => {
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": `v1=${GOOD},v2=zzz,v3=zzz` } })).toBe("verified");
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": `v2=zzz, v1=${GOOD}` } })).toBe("verified");
  });

  it("checks only v1, so a downgrade or a missing v1 fails", async () => {
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": `v2=${GOOD}` } })).toBe("failed");
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": `v0=${GOOD},v1=${"0".repeat(64)}` } })).toBe("failed");
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": GOOD } })).toBe("failed");
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": `v1=${"0".repeat(64)},v1=${GOOD}` } })).toBe("failed");
  });

  it("fails on a missing header, a short digest or a changed body", async () => {
    expect(await ctx(circleci, { env, body: "hello world" })).toBe("failed");
    expect(await ctx(circleci, { env, body: "hello world", headers: { "circleci-signature": "v1=not-a-valid-signature" } })).toBe("failed");
    expect(await ctx(circleci, { env, body: "hello world!", headers: { "circleci-signature": `v1=${GOOD}` } })).toBe("failed");
  });
});

describe("Linear (Linear-Signature plus the signed webhookTimestamp)", () => {
  const env = { LINEAR_WEBHOOK_SECRET: "linear-signing-secret" };
  const NOW = 1_676_056_940_508;
  const BODY_WITH_TIME = `{"webhookTimestamp":${NOW}}`;
  const SIG = "59906e2d82c9df48be303e74ec032828dacbb1599296dbe77f0ac9f1b892f775";

  it("verifies a known vector with a fresh timestamp", async () => {
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, nowMs: NOW, headers: { "Linear-Signature": SIG } })).toBe("verified");
  });

  it("is not configured without a secret", async () => {
    expect(await ctx(linear, { body: BODY_WITH_TIME })).toBe("not_configured");
  });

  it("accepts a timestamp up to 60 seconds either side of now, and no further", async () => {
    const headers = { "Linear-Signature": SIG };
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, headers, nowMs: NOW + 60_000 })).toBe("verified");
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, headers, nowMs: NOW - 60_000 })).toBe("verified");
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, headers, nowMs: NOW + 60_001 })).toBe("failed");
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, headers, nowMs: NOW - 60_001 })).toBe("failed");
  });

  it("fails on a missing, wrong or tampered signature", async () => {
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, nowMs: NOW })).toBe("failed");
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, nowMs: NOW, headers: { "Linear-Signature": "0".repeat(64) } })).toBe("failed");
    expect(await ctx(linear, { env, body: `${BODY_WITH_TIME} `, nowMs: NOW, headers: { "Linear-Signature": SIG } })).toBe("failed");
    expect(await ctx(linear, { env, body: BODY_WITH_TIME, nowMs: NOW, headers: { "Linear-Signature": SIG.slice(0, 62) } })).toBe("failed");
  });

  async function signedContext(body: string, nowMs: number, headers: Record<string, string> = {}): Promise<Verification> {
    return ctx(linear, { env, body, nowMs, headers: { "Linear-Signature": await hmacHex("SHA-256", "linear-signing-secret", body), ...headers } });
  }

  it("fails when the signed body has no usable webhookTimestamp", async () => {
    expect(await signedContext('{"a":1}', NOW)).toBe("failed");
    expect(await signedContext(`{"webhookTimestamp":"${NOW}"}`, NOW)).toBe("failed");
    expect(await signedContext('{"webhookTimestamp":null}', NOW)).toBe("failed");
    expect(await signedContext("not json", NOW)).toBe("failed");
  });

  it("trusts only the signed body timestamp, never the unsigned Linear-Timestamp header", async () => {
    expect(await signedContext(BODY_WITH_TIME, NOW + 3_600_000, { "Linear-Timestamp": String(NOW + 3_600_000) })).toBe("failed");
  });
});

describe("GitLab (secret token and signing token)", () => {
  // Standard Webhooks vector computed outside this project.
  const TOKEN = "whsec_Z2l0bGFiLXNpZ25pbmcta2V5LTAxMjM0NTY3ODlhYmNkZWY=";
  const ID = "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W";
  const TS = "1744578123";
  const SIG = "v1,tlhxTwdG0Ipcra/GQNa3jkT8OTR3L+et0E81NoXeEGc=";
  const NOW = Number(TS) * 1000;
  const env = { GITLAB_WEBHOOK_SIGNING_TOKEN: TOKEN };
  const headers = { "webhook-id": ID, "webhook-timestamp": TS, "webhook-signature": SIG };

  it("verifies a known Standard Webhooks signature", async () => {
    expect(await ctx(gitlab, { env, body: BODY, headers, nowMs: NOW })).toBe("verified");
  });

  it("is not configured with neither secret", async () => {
    expect(await ctx(gitlab, { body: BODY })).toBe("not_configured");
  });

  it("accepts any signature in a space-separated list, other versions included", async () => {
    const withOthers = { ...headers, "webhook-signature": `v1,AAAA ${SIG} v1a,BBBB` };
    expect(await ctx(gitlab, { env, body: BODY, headers: withOthers, nowMs: NOW })).toBe("verified");
    expect(await ctx(gitlab, { env, body: BODY, headers: { ...headers, "webhook-signature": `v1,AAAA v1,BBBB` }, nowMs: NOW })).toBe("failed");
  });

  it("accepts a timestamp within five minutes and no further", async () => {
    expect(await ctx(gitlab, { env, body: BODY, headers, nowMs: NOW + 300_000 })).toBe("verified");
    expect(await ctx(gitlab, { env, body: BODY, headers, nowMs: NOW - 300_000 })).toBe("verified");
    expect(await ctx(gitlab, { env, body: BODY, headers, nowMs: NOW + 301_000 })).toBe("failed");
    expect(await ctx(gitlab, { env, body: BODY, headers, nowMs: NOW - 301_000 })).toBe("failed");
  });

  it.each([
    ["no webhook-id", { "webhook-timestamp": TS, "webhook-signature": SIG }],
    ["no webhook-timestamp", { "webhook-id": ID, "webhook-signature": SIG }],
    ["no webhook-signature", { "webhook-id": ID, "webhook-timestamp": TS }],
    ["a different webhook-id", { ...headers, "webhook-id": "msg_other" }],
    ["a different timestamp", { ...headers, "webhook-timestamp": "1744578124" }],
    ["a non-numeric timestamp", { ...headers, "webhook-timestamp": "yesterday" }],
    ["a signature without the v1, prefix", { ...headers, "webhook-signature": SIG.slice(3) }],
    ["a v2 prefix", { ...headers, "webhook-signature": SIG.replace("v1,", "v2,") }],
    ["an empty signature", { ...headers, "webhook-signature": "" }],
  ])("fails with %s", async (_name, h) => {
    expect(await ctx(gitlab, { env, body: BODY, headers: h, nowMs: NOW })).toBe("failed");
  });

  it("fails when the body changes", async () => {
    expect(await ctx(gitlab, { env, body: `${BODY} `, headers, nowMs: NOW })).toBe("failed");
  });

  it("fails closed on a signing token that cannot be decoded", async () => {
    for (const bad of ["whsec_", "whsec_!!!!", "whsec_a", "not base64 at all"]) {
      expect(await ctx(gitlab, { env: { GITLAB_WEBHOOK_SIGNING_TOKEN: bad }, body: BODY, headers, nowMs: NOW })).toBe("failed");
    }
  });

  it("accepts a signing token pasted without its whsec_ prefix", async () => {
    expect(await ctx(gitlab, { env: { GITLAB_WEBHOOK_SIGNING_TOKEN: TOKEN.slice(6) }, body: BODY, headers, nowMs: NOW })).toBe("verified");
  });

  describe("secret token (X-Gitlab-Token, sent as plain text)", () => {
    const tokenEnv = { GITLAB_WEBHOOK_SECRET: "my-secret-token" };

    it("verifies an exact match", async () => {
      expect(await ctx(gitlab, { env: tokenEnv, headers: { "X-Gitlab-Token": "my-secret-token" } })).toBe("verified");
    });

    it.each([["missing", undefined], ["wrong", "other"], ["a prefix", "my-secret"], ["a suffix", "my-secret-token-"], ["empty", ""]])(
      "fails when the token is %s",
      async (_name, value) => {
        const h: Record<string, string> = value === undefined ? {} : { "X-Gitlab-Token": value };
        expect(await ctx(gitlab, { env: tokenEnv, headers: h })).toBe("failed");
      },
    );
  });

  describe("both configured", () => {
    const both = { GITLAB_WEBHOOK_SECRET: "my-secret-token", GITLAB_WEBHOOK_SIGNING_TOKEN: TOKEN };

    it("needs both to pass", async () => {
      expect(await ctx(gitlab, { env: both, body: BODY, nowMs: NOW, headers: { ...headers, "X-Gitlab-Token": "my-secret-token" } })).toBe("verified");
      expect(await ctx(gitlab, { env: both, body: BODY, nowMs: NOW, headers })).toBe("failed");
      expect(await ctx(gitlab, { env: both, body: BODY, nowMs: NOW, headers: { "X-Gitlab-Token": "my-secret-token" } })).toBe("failed");
      expect(await ctx(gitlab, { env: both, body: BODY, nowMs: NOW, headers: { ...headers, "X-Gitlab-Token": "wrong" } })).toBe("failed");
    });
  });
});

describe("Netlify (X-Webhook-Signature, a JWS)", () => {
  const SECRET = "netlify-jws-secret";
  const env = { NETLIFY_WEBHOOK_SECRET: SECRET };
  // Computed outside this project, for BODY.
  const JWS =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJuZXRsaWZ5Iiwic2hhMjU2IjoiOTNhMjM5NzFhOTE0ZTVlYWNiZjBhOGQyNTE1NGNkYTMwOWMzYzFjNzJmYmI5OTE0ZDQ3YzYwZjNjYjY4MTU4OCJ9.lLbhN3HJXRXV8RUN5gpEmsdfdo5z4tCP8jA7qpT5q1U";

  async function jws(header: unknown, claims: unknown, secret = SECRET, signWith?: string): Promise<string> {
    const h = base64Url(JSON.stringify(header));
    const c = base64Url(JSON.stringify(claims));
    const hex = await hmacHex("SHA-256", signWith ?? secret, `${h}.${c}`);
    const raw = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
    return `${h}.${c}.${base64Url(raw)}`;
  }

  it("verifies a known JWS", async () => {
    expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": JWS } })).toBe("verified");
  });

  it("is not configured without a secret", async () => {
    expect(await ctx(netlify, { body: BODY })).toBe("not_configured");
  });

  it("verifies a token built here too (so the builder below is sound)", async () => {
    const token = await jws({ alg: "HS256", typ: "JWT" }, { iss: "netlify", sha256: await sha256Hex(BODY) });
    expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": token } })).toBe("verified");
  });

  it("fails when the body is not the one that was hashed", async () => {
    expect(await ctx(netlify, { env, body: `${BODY} `, headers: { "X-Webhook-Signature": JWS } })).toBe("failed");
  });

  it("fails on a missing header or a wrong secret", async () => {
    expect(await ctx(netlify, { env, body: BODY })).toBe("failed");
    expect(await ctx(netlify, { env: { NETLIFY_WEBHOOK_SECRET: "other" }, body: BODY, headers: { "X-Webhook-Signature": JWS } })).toBe("failed");
  });

  it("refuses every algorithm but HS256, including none", async () => {
    const claims = { iss: "netlify", sha256: await sha256Hex(BODY) };
    const none = `${base64Url(JSON.stringify({ alg: "none" }))}.${base64Url(JSON.stringify(claims))}.`;
    expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": none } })).toBe("failed");
    for (const alg of ["HS384", "HS512", "RS256", "hs256", "None", ""]) {
      const token = await jws({ alg, typ: "JWT" }, claims);
      expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": token } })).toBe("failed");
    }
  });

  it("checks the issuer and the body hash claims", async () => {
    const good = await sha256Hex(BODY);
    const header = { alg: "HS256" };
    for (const claims of [
      { iss: "someone-else", sha256: good },
      { sha256: good },
      { iss: "netlify" },
      { iss: "netlify", sha256: 5 },
      { iss: "netlify", sha256: await sha256Hex("another body") },
      { iss: "netlify", sha256: good.slice(0, 63) },
    ]) {
      const token = await jws(header, claims);
      expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": token } })).toBe("failed");
    }
  });

  it("accepts an upper-case hex hash claim, since it is hex either way", async () => {
    const token = await jws({ alg: "HS256" }, { iss: "netlify", sha256: (await sha256Hex(BODY)).toUpperCase() });
    expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": token } })).toBe("verified");
  });

  it("honours exp when present", async () => {
    const sha256 = await sha256Hex(BODY);
    const nowMs = 1_800_000_000_000;
    const expired = await jws({ alg: "HS256" }, { iss: "netlify", sha256, exp: 1_799_999_999 });
    const live = await jws({ alg: "HS256" }, { iss: "netlify", sha256, exp: 1_800_000_100 });
    const junk = await jws({ alg: "HS256" }, { iss: "netlify", sha256, exp: "soon" });
    expect(await ctx(netlify, { env, body: BODY, nowMs, headers: { "X-Webhook-Signature": expired } })).toBe("failed");
    expect(await ctx(netlify, { env, body: BODY, nowMs, headers: { "X-Webhook-Signature": live } })).toBe("verified");
    expect(await ctx(netlify, { env, body: BODY, nowMs, headers: { "X-Webhook-Signature": junk } })).toBe("failed");
  });

  it("fails on tokens that are not three base64url parts", async () => {
    for (const token of ["", "abc", "a.b", "a.b.c.d", "..", "a..c", "!!!.???.***", `${JWS}.extra`, JWS.replace(/\./g, "/")]) {
      expect(await ctx(netlify, { env, body: BODY, headers: { "X-Webhook-Signature": token } })).toBe("failed");
    }
  });

  it("fails when the payload part was altered after signing", async () => {
    const [h, , s] = JWS.split(".");
    const forged = `${h}.${base64Url(JSON.stringify({ iss: "netlify", sha256: await sha256Hex("evil") }))}.${s}`;
    expect(await ctx(netlify, { env, body: "evil", headers: { "X-Webhook-Signature": forged } })).toBe("failed");
  });
});

describe("Railway (shared secret in an X-Webhook-Secret custom header; Railway does not sign)", () => {
  const env = { RAILWAY_WEBHOOK_SECRET: "railway-shared-secret" };

  it("verifies an exact match", async () => {
    expect(await ctx(railway, { env, headers: { "X-Webhook-Secret": "railway-shared-secret" } })).toBe("verified");
  });

  it("is not configured without a secret", async () => {
    expect(await ctx(railway, {})).toBe("not_configured");
  });

  it.each([["missing", undefined], ["wrong", "nope"], ["a prefix", "railway-shared"], ["a suffix", "railway-shared-secret2"], ["empty", ""]])(
    "fails when the header is %s",
    async (_name, value) => {
      const headers: Record<string, string> = value === undefined ? {} : { "X-Webhook-Secret": value };
      expect(await ctx(railway, { env, headers })).toBe("failed");
    },
  );

  it("does not accept the secret in another header", async () => {
    expect(await ctx(railway, { env, headers: { Authorization: "Bearer railway-shared-secret" } })).toBe("failed");
  });
});

// ---------------------------------------------------------------------------
// The whole Worker
// ---------------------------------------------------------------------------

interface WorkerCase {
  name: string;
  provider: string;
  payload: unknown;
  headers: Record<string, string>;
  env: Env;
  /** Headers that sign `raw`, correctly. */
  sign: (raw: string) => Promise<Record<string, string>>;
  /** Headers that carry a signature made with the wrong secret. */
  signWrong: (raw: string) => Promise<Record<string, string>>;
  /** Run with the clock at this instant, for providers with a replay window. */
  at?: number;
  /** Another provider's env var, to prove it does not leak across providers. */
  otherEnv: Env;
  /**
   * Whether the credential covers the body. A signature does; GitLab's secret
   * token and Railway's shared secret are plain tokens and do not.
   */
  bodyBound: boolean;
}

const GITLAB_TOKEN = "whsec_Z2l0bGFiLXNpZ25pbmcta2V5LTAxMjM0NTY3ODlhYmNkZWY=";
const GITLAB_KEY = Uint8Array.from(atob(GITLAB_TOKEN.slice(6)), (c) => c.charCodeAt(0));

async function standardWebhooks(raw: string, nowMs: number, key: Uint8Array): Promise<Record<string, string>> {
  const id = "msg_test_delivery";
  const ts = String(Math.floor(nowMs / 1000));
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, bytes(`${id}.${ts}.${raw}`) as BufferSource));
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${base64(digest)}` };
}

async function netlifyJws(raw: string, secret: string): Promise<Record<string, string>> {
  const h = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const c = base64Url(JSON.stringify({ iss: "netlify", sha256: await sha256Hex(raw) }));
  const hex = await hmacHex("SHA-256", secret, `${h}.${c}`);
  const sig = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  return { "X-Webhook-Signature": `${h}.${c}.${base64Url(sig)}` };
}

const LINEAR_TIME = commentCreate.webhookTimestamp;

const CASES: WorkerCase[] = [
  {
    name: "GitHub",
    bodyBound: true,
    provider: "github",
    payload: issueOpened,
    headers: { "X-GitHub-Event": "issues", "X-GitHub-Delivery": "d-1" },
    env: { GITHUB_WEBHOOK_SECRET: "gh-secret" },
    sign: async (raw) => ({ "X-Hub-Signature-256": `sha256=${await hmacHex("SHA-256", "gh-secret", raw)}` }),
    signWrong: async (raw) => ({ "X-Hub-Signature-256": `sha256=${await hmacHex("SHA-256", "not-it", raw)}` }),
    otherEnv: { VERCEL_WEBHOOK_SECRET: "x" },
  },
  {
    name: "GitLab (signing token)",
    bodyBound: true,
    provider: "gitlab",
    payload: pipelineRunning,
    headers: { "X-Gitlab-Event": "Pipeline Hook" },
    env: { GITLAB_WEBHOOK_SIGNING_TOKEN: GITLAB_TOKEN },
    sign: (raw) => standardWebhooks(raw, Date.now(), GITLAB_KEY),
    signWrong: (raw) => standardWebhooks(raw, Date.now(), new TextEncoder().encode("another key")),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "GitLab (secret token)",
    bodyBound: false,
    provider: "gitlab",
    payload: pipelineRunning,
    headers: { "X-Gitlab-Event": "Pipeline Hook" },
    env: { GITLAB_WEBHOOK_SECRET: "gl-token" },
    sign: async () => ({ "X-Gitlab-Token": "gl-token" }),
    signWrong: async () => ({ "X-Gitlab-Token": "other-token" }),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "Vercel",
    bodyBound: true,
    provider: "vercel",
    payload: vercelCreated,
    headers: {},
    env: { VERCEL_WEBHOOK_SECRET: "vc-secret" },
    sign: async (raw) => ({ "x-vercel-signature": await hmacHex("SHA-1", "vc-secret", raw) }),
    signWrong: async (raw) => ({ "x-vercel-signature": await hmacHex("SHA-1", "not-it", raw) }),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "Netlify",
    bodyBound: true,
    provider: "netlify",
    payload: deployBuilding,
    headers: {},
    env: { NETLIFY_WEBHOOK_SECRET: "nl-secret" },
    sign: (raw) => netlifyJws(raw, "nl-secret"),
    signWrong: (raw) => netlifyJws(raw, "not-it"),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "Railway",
    bodyBound: false,
    provider: "railway",
    payload: railwayBuilding,
    headers: {},
    env: { RAILWAY_WEBHOOK_SECRET: "rw-secret" },
    sign: async () => ({ "X-Webhook-Secret": "rw-secret" }),
    signWrong: async () => ({ "X-Webhook-Secret": "not-it" }),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "CircleCI",
    bodyBound: true,
    provider: "circleci",
    payload: workflowCompleted,
    headers: { "circleci-event-type": "workflow-completed" },
    env: { CIRCLECI_WEBHOOK_SECRET: "cc-secret" },
    sign: async (raw) => ({ "circleci-signature": `v1=${await hmacHex("SHA-256", "cc-secret", raw)}` }),
    signWrong: async (raw) => ({ "circleci-signature": `v1=${await hmacHex("SHA-256", "not-it", raw)}` }),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "Sentry",
    bodyBound: true,
    provider: "sentry",
    payload: eventAlert,
    headers: { "Sentry-Hook-Resource": "event_alert" },
    env: { SENTRY_WEBHOOK_SECRET: "st-secret" },
    sign: async (raw) => ({ "Sentry-Hook-Signature": await hmacHex("SHA-256", "st-secret", raw) }),
    signWrong: async (raw) => ({ "Sentry-Hook-Signature": await hmacHex("SHA-256", "not-it", raw) }),
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
  {
    name: "Linear",
    bodyBound: true,
    provider: "linear",
    payload: commentCreate,
    headers: { "Linear-Event": "Comment", "Linear-Delivery": "d-1" },
    env: { LINEAR_WEBHOOK_SECRET: "ln-secret" },
    sign: async (raw) => ({ "Linear-Signature": await hmacHex("SHA-256", "ln-secret", raw) }),
    signWrong: async (raw) => ({ "Linear-Signature": await hmacHex("SHA-256", "not-it", raw) }),
    at: LINEAR_TIME,
    otherEnv: { GITHUB_WEBHOOK_SECRET: "x" },
  },
];

describe.each(CASES)("the Worker with a $name secret configured", (c) => {
  const raw = JSON.stringify(c.payload);

  function freeze(): void {
    if (c.at !== undefined) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(c.at);
    }
  }

  it("forwards a delivery whose signature is right", async () => {
    freeze();
    const { res, sent } = await deliver(c.provider, null, { raw, env: c.env, headers: { ...c.headers, ...(await c.sign(raw)) } });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("answers 401 and forwards nothing when the signature is wrong", async () => {
    freeze();
    const { res, json, sent } = await deliver(c.provider, null, { raw, env: c.env, headers: { ...c.headers, ...(await c.signWrong(raw)) } });
    expect(res.status).toBe(401);
    expect(json["error"]).toBe("invalid_signature");
    expect(sent).toHaveLength(0);
  });

  it("answers 401 and forwards nothing when the signature is missing", async () => {
    freeze();
    const { res, sent } = await deliver(c.provider, null, { raw, env: c.env, headers: c.headers });
    expect(res.status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  if (c.bodyBound) {
    it("answers 401 when the body was changed after signing", async () => {
      freeze();
      const signature = await c.sign(raw);
      const { res, sent } = await deliver(c.provider, null, { raw: `${raw} `, env: c.env, headers: { ...c.headers, ...signature } });
      expect(res.status).toBe(401);
      expect(sent).toHaveLength(0);
    });
  }

  it("checks the signature before the body is parsed", async () => {
    freeze();
    const { res } = await deliver(c.provider, null, { raw: "{ not json", env: c.env, headers: c.headers });
    expect(res.status).toBe(401);
  });

  it("is unaffected by another provider's secret", async () => {
    freeze();
    const { res, sent } = await deliver(c.provider, null, { raw, env: c.otherEnv, headers: c.headers });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("is the URL secret alone, as before, when no signature secret is set", async () => {
    freeze();
    const { res, sent } = await deliver(c.provider, null, { raw, env: {}, headers: c.headers });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });
});

describe("a 401 is never sent to PingRoom", () => {
  it("answers 401 before it considers an event it would ignore", async () => {
    const fetchMock = stubPingRoom();
    const { res } = await deliver("github", { zen: "x" }, { env: { GITHUB_WEBHOOK_SECRET: "s" }, headers: { "X-GitHub-Event": "push" } }, fetchMock);
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
