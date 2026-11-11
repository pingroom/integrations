import { vi, type Mock } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";

export const ROOM = "ABCDEF123456";
export const SECRET = "Abc123_xyz-0987654321ABCDEFghijklmn";
export const WORKER = "https://integrations.example";
export const API = "https://api.pingroom.io";
export const FORWARD_URL = `${API}/api/webhooks/${ROOM}/${SECRET}`;

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** What the Worker sent to PingRoom. */
export interface Sent {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: Record<string, unknown>;
  init: RequestInit;
}

export type PingRoomFetch = Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>;

export function pingroomOk(body: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({ success: true, message: "Webhook triggered successfully", notification_id: "n-1", ...body }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

/** Replace global fetch with a fake PingRoom. Nothing in the tests reaches the network. */
export function stubPingRoom(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response> = () => pingroomOk(),
): PingRoomFetch {
  const mock: PingRoomFetch = vi.fn(async (input, init) => handler(input, init));
  vi.stubGlobal("fetch", mock);
  return mock;
}

export function sentCalls(mock: PingRoomFetch): Sent[] {
  return mock.mock.calls.map(([input, init]) => {
    const requestInit = init ?? {};
    return {
      url: String(input),
      method: requestInit.method,
      headers: new Headers(requestInit.headers),
      body: JSON.parse(String(requestInit.body)) as Record<string, unknown>,
      init: requestInit,
    };
  });
}

export interface DeliverOptions {
  headers?: Record<string, string>;
  env?: Env;
  /** Send these exact bytes instead of JSON.stringify(payload). */
  raw?: string | Uint8Array;
  path?: string;
  method?: string;
}

export interface Delivered {
  res: Response;
  json: Record<string, unknown>;
  sent: Sent[];
  fetchMock: PingRoomFetch;
}

/** POST a payload to `/{provider}/{ROOM}/{SECRET}` on the Worker, with PingRoom faked. */
export async function deliver(
  provider: string,
  payload: unknown,
  options: DeliverOptions = {},
  fetchMock: PingRoomFetch = stubPingRoom(),
): Promise<Delivered> {
  const body = options.raw ?? JSON.stringify(payload);
  const request = new Request(`${WORKER}${options.path ?? `/${provider}/${ROOM}/${SECRET}`}`, {
    method: options.method ?? "POST",
    headers: { "Content-Type": "application/json", ...options.headers },
    body: (options.method ?? "POST") === "POST" ? (body as BodyInit) : null,
  });
  const res = await worker.fetch(request, options.env ?? {}, ctx);
  const text = await res.text();
  return { res, json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>), sent: sentCalls(fetchMock), fetchMock };
}

/** Run the Worker on a ready-made Request. */
export async function call(request: Request, env: Env = {}): Promise<Response> {
  return worker.fetch(request, env, ctx);
}

// ---------------------------------------------------------------------------
// Signing helpers for the tests. These are written independently of src/ and
// are checked against known-answer vectors in test/signatures.test.ts.
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

export function bytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? enc.encode(value) : value;
}

export async function hmacHex(algorithm: "SHA-1" | "SHA-256", secret: string, body: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret) as BufferSource, { name: "HMAC", hash: algorithm }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(body) as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(body: string | Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(body) as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64(data: Uint8Array): string {
  let binary = "";
  for (const b of data) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

export function base64Url(data: Uint8Array | string): string {
  const raw = typeof data === "string" ? enc.encode(data) : data;
  return base64(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Deep-copy a fixture so a test can change it without touching the shared import. */
export function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Set a nested value on a fixture copy: `set(copy, "a.b.c", 1)`. */
export function set(target: unknown, path: string, value: unknown): void {
  const keys = path.split(".");
  let current = target as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) {
    current = current[key] as Record<string, unknown>;
  }
  current[keys[keys.length - 1] as string] = value;
}
