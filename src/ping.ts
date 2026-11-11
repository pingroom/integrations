/**
 * The PingRoom incoming-webhook body this Worker produces, and the helpers
 * every provider translator shares: plain-text cleaning, grapheme-safe
 * clipping, link allow-listing, correlation ids and idempotency keys.
 *
 * Limits come from PingRoom's own validation (TriggerWebhookRequest and
 * PingTextLimits): title 40, message 120 (the private-room ceiling; public
 * rooms allow 160 but the webhook URL does not reveal which kind of room it
 * is), link button label 26, URL 2048, correlation_id 255.
 */

import { sha256Hex } from "./crypto";

export const LIMITS = {
  title: 40,
  message: 120,
  buttonLabel: 26,
  url: 2048,
  correlationId: 255,
} as const;

export type LiveState = "running" | "done" | "failed";

/** The tappable-link pair PingRoom reads from `data`. */
export interface PingLink {
  url: string;
  button_label: string;
}

export interface LiveStatusBlock {
  state: LiveState;
  message?: string;
}

/**
 * The body POSTed to `/api/webhooks/{roomCode}/{secret}`. A body with
 * `live_status` is a live progress card; one without is an ordinary Ping.
 */
export interface PingBody {
  title: string;
  /** Ordinary Pings only. Live cards carry their text in `live_status.message`. */
  message?: string;
  correlation_id: string;
  /** Present, and `true`, only for failures. */
  is_urgent?: true;
  data?: PingLink;
  live_status?: LiveStatusBlock;
}

// ---------------------------------------------------------------------------
// Plain text and clipping
// ---------------------------------------------------------------------------

/** Longest input `plain` looks at, in UTF-16 units. */
const MAX_INPUT = 10_000;

/** Whitespace-like controls that become a single space. */
const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
/** Remaining C0/C1 controls and DEL. */
const CONTROLS = /[\u0000-\u001F\u007F-\u009F]/g;
/** The same set, without the global flag, for yes/no tests. */
const HAS_CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
/**
 * Invisible characters that can hide or reorder text: zero-width space, word
 * joiner, byte-order mark and the bidi embedding, override and isolate
 * controls. ZWJ, ZWNJ, LRM and RLM stay, because emoji sequences and
 * right-to-left scripts need them.
 */
const INVISIBLES = /[\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g;
/** A surrogate half with no partner. PHP's json_decode rejects these. */
const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/**
 * Markdown links and images, `[label](url)` and `![alt](url)`. PingRoom
 * clients draw `[label](https://...)` as a tappable label that hides its
 * destination, so a label from a third party must never reach a Ping with its
 * URL attached. Only the label is kept.
 */
const MARKDOWN_LINKS = /!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g;

/**
 * Plain text from any value: strings only, no control characters, no line
 * breaks, no markdown link targets, single spaces, trimmed. Anything that is
 * not a string becomes the empty string.
 */
export function plain(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  // Nothing here is ever longer than a few hundred characters once clipped, so
  // do not run five regexes over a 500 KB pull request body.
  return value
    .slice(0, MAX_INPUT)
    .replace(LONE_SURROGATES, "\uFFFD")
    .replace(LINE_BREAKS, " ")
    .replace(CONTROLS, "")
    .replace(INVISIBLES, "")
    .replace(MARKDOWN_LINKS, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Length in Unicode code points, which is how PingRoom counts characters. */
function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) {
    count++;
  }
  return count;
}

/**
 * Clip to at most `max` code points. The cut falls on a grapheme boundary, so
 * an emoji, a flag or a combining sequence is never split, and the result ends
 * in a single "…" (U+2026) when anything was removed. Never throws and never
 * rejects: short input comes back unchanged.
 */
export function clip(text: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (codePointLength(text) <= max) {
    return text;
  }
  const budget = max - 1;
  let used = 0;
  let kept = "";
  for (const { segment } of segmenter.segment(text)) {
    const size = codePointLength(segment);
    if (used + size > budget) {
      break;
    }
    kept += segment;
    used += size;
  }
  return `${kept.trimEnd()}…`;
}

/** `clip(plain(value), max)`. */
export function text(value: unknown, max: number): string {
  return clip(plain(value), max);
}

/** Join the non-empty parts with a middle dot, then clip the whole. */
export function joinParts(parts: ReadonlyArray<unknown>, max: number): string {
  const cleaned: string[] = [];
  for (const part of parts) {
    const value = plain(part);
    if (value !== "") {
      cleaned.push(value);
    }
  }
  return clip(cleaned.join(" · "), max);
}

/** Upper-case the first letter, for status words built from provider enums. */
export function capitalize(word: string): string {
  return word === "" ? word : word.charAt(0).toUpperCase() + word.slice(1);
}

/** "63" seconds to "1m 3s". Returns "" for anything but a non-negative number. */
export function formatDuration(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}h ${m}m`;
  }
  if (m > 0) {
    return `${m}m ${s}s`;
  }
  return `${s}s`;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/**
 * Which hosts a provider's link may point at: an allow-list of registrable
 * domains (each matches itself and its subdomains, on the default port), or
 * any https host for products people host themselves (GitLab, Sentry).
 */
export type LinkPolicy =
  | { readonly hosts: readonly string[] }
  | { readonly anyHttps: true };

/**
 * A link for `data.url` and `data.button_label`, or `undefined` when the URL
 * is missing, malformed, too long, carries credentials, is not https, or
 * (under an allow-list policy) points at a host the provider does not own.
 * The URL returned is the parsed, normalised form.
 */
export function link(raw: unknown, policy: LinkPolicy, label: string): PingLink | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const candidate = raw.trim();
  if (candidate === "" || candidate.length > LIMITS.url || HAS_CONTROL.test(candidate)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }
  if (parsed.hostname === "") {
    return undefined;
  }
  if ("hosts" in policy) {
    if (parsed.port !== "" || !hostAllowed(parsed.hostname, policy.hosts)) {
      return undefined;
    }
  }
  if (parsed.href.length > LIMITS.url) {
    return undefined;
  }
  const buttonLabel = text(label, LIMITS.buttonLabel);
  if (buttonLabel === "") {
    return undefined;
  }
  return { url: parsed.href, button_label: buttonLabel };
}

/** True when `hostname` is one of `hosts` or a subdomain of one. */
export function hostAllowed(hostname: string, hosts: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

/** Stable id for the thing an event is about, e.g. `github:run:123`. */
export function correlationId(...parts: ReadonlyArray<string | number>): string {
  const joined = parts.map((part) => plain(String(part))).join(":");
  return joined.length > LIMITS.correlationId ? joined.slice(0, LIMITS.correlationId) : joined;
}

export interface PingInput {
  title: string;
  message?: string;
  correlationId: string;
  urgent?: boolean;
  link?: PingLink | undefined;
}

/** An ordinary Ping: one alert per POST. */
export function buildPing(input: PingInput): PingBody {
  const body: PingBody = {
    title: text(input.title, LIMITS.title) || "PingRoom",
    correlation_id: input.correlationId,
  };
  const message = text(input.message, LIMITS.message);
  if (message !== "") {
    body.message = message;
  }
  if (input.urgent === true) {
    body.is_urgent = true;
  }
  if (input.link !== undefined) {
    body.data = input.link;
  }
  return body;
}

export interface CardInput {
  title: string;
  state: LiveState;
  message?: string;
  correlationId: string;
  urgent?: boolean;
  link?: PingLink | undefined;
}

/**
 * A live progress card. The first POST for a correlation id starts it, later
 * `running` POSTs move it in place, and the first `done` or `failed` ends it.
 */
export function buildCard(input: CardInput): PingBody {
  const live: LiveStatusBlock = { state: input.state };
  const message = text(input.message, LIMITS.message);
  if (message !== "") {
    live.message = message;
  }
  const body: PingBody = {
    title: text(input.title, LIMITS.title) || "PingRoom",
    correlation_id: input.correlationId,
    live_status: live,
  };
  if (input.urgent === true) {
    body.is_urgent = true;
  }
  if (input.link !== undefined) {
    body.data = input.link;
  }
  return body;
}

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

/** What a translator knows about the identity of one delivery. */
export interface IdempotencySource {
  /** The provider's own delivery id, from a header or a documented body field. */
  deliveryId?: string | null | undefined;
  event: string;
  /** Stable id of the object the event is about. */
  objectId: string;
  /** The state the object moved to. */
  state: string;
}

/** Printable ASCII, no spaces: safe inside a header value. */
const USABLE_DELIVERY_ID = /^[\x21-\x7e]{1,200}$/;

/**
 * The `Idempotency-Key` to send with a Ping. The provider's own delivery id
 * when it has one, so a provider retry (the same delivery id) replays the
 * first result instead of creating a second Ping. Otherwise a SHA-256 over
 * provider, event, object id and state: the same thing in the same state maps
 * to the same key.
 */
export async function idempotencyKey(provider: string, source: IdempotencySource): Promise<string> {
  const id = source.deliveryId;
  if (typeof id === "string" && USABLE_DELIVERY_ID.test(id)) {
    return `${provider}:${id}`;
  }
  return sha256Hex(JSON.stringify([provider, source.event, source.objectId, source.state]));
}
