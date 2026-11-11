import { fromHex, hmac, timingSafeEqual, utf8 } from "../crypto";
import type { Verification } from "../types";

/** A configured secret, or undefined when the variable is unset or empty. */
export function configured(value: string | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Compare a hex HMAC from a header with the HMAC of `message` under `secret`.
 * `provided` must be exactly the digest's length in hex; anything else fails.
 */
export async function hexHmacMatches(
  hash: "SHA-1" | "SHA-256",
  secret: string,
  message: Uint8Array,
  provided: string | null | undefined,
): Promise<boolean> {
  if (typeof provided !== "string") {
    return false;
  }
  const digestBytes = hash === "SHA-1" ? 20 : 32;
  const candidate = fromHex(provided.trim());
  if (candidate === null || candidate.byteLength !== digestBytes) {
    return false;
  }
  const expected = await hmac(hash, utf8(secret), message);
  return timingSafeEqual(candidate, expected);
}

export function verdict(ok: boolean): Verification {
  return ok ? "verified" : "failed";
}
