import { clip, plain, type IdempotencySource, type PingBody } from "./ping";
import type { Translation } from "./types";

/** An accepted event: forward `ping`. */
export function accept(ping: PingBody, idempotency: IdempotencySource): Translation {
  return { kind: "ping", ping, idempotency };
}

/** A recognised but uninteresting event. Answered 202 and not forwarded. */
export function ignored(reason: string, status: 200 | 202 = 202): Translation {
  return { kind: "ignored", reason, status };
}

/** A delivery that cannot be translated because a required field is missing. */
export function invalid(message: string): Translation {
  return { kind: "invalid", message };
}

/**
 * Attacker-controlled text (an event name from a header or body) made safe to
 * echo back in a `reason` or `message`: plain, short.
 */
export function label(value: unknown): string {
  const cleaned = clip(plain(value), 60);
  return cleaned === "" ? "(none)" : cleaned;
}
