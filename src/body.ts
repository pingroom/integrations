/**
 * Reading a request body under a size cap.
 */

import { errorResponse } from "./respond";

/** Largest request body accepted, in bytes. */
export const MAX_BODY_BYTES = 1_048_576;

export type BodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; response: Response };

/**
 * Read at most `max` bytes. A declared `Content-Length` over the cap is
 * refused without reading anything; the streaming count stays authoritative
 * because that header may be absent (chunked) or wrong.
 */
export async function readBody(request: Request, max: number): Promise<BodyResult> {
  const tooLarge = (): BodyResult => ({
    ok: false,
    response: errorResponse(413, "payload_too_large", "The request body is larger than 1 MB."),
  });

  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    if (!/^\d{1,15}$/.test(declared.trim())) {
      return {
        ok: false,
        response: errorResponse(400, "invalid_content_length", "Content-Length is not a number."),
      };
    }
    if (Number(declared.trim()) > max) {
      return tooLarge();
    }
  }

  if (request.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "unreadable_body", "The request body could not be read."),
    };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}
