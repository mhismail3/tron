import { GatewayError } from "../../errors.js";

export function utf8Page(text: string, source: string, offset = 0, limit = 4096) {
  utf8Bounds(source, offset, limit);
  const bytes = Buffer.from(text);
  return utf8Window(bytes.subarray(Math.min(offset, bytes.length), offset + limit + 1), bytes.length, source, offset, limit);
}

export function utf8Bounds(source: string, offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new GatewayError("invalid_request", `${source}: invalid page: offset must be 0 or more and limit 1 to 4096 bytes`);
}

export function utf8Window(window: Buffer, total: number, source: string, offset: number, limit: number) {
  if (offset > total || (offset < total && (window[0]! & 0xc0) === 0x80)) throw new GatewayError("invalid_request", `${source}: offset ${offset} is not a UTF-8 character start within the ${total}-byte report page`);
  let end = Math.min(total, offset + limit);
  while (end < total && end > offset && (window[end - offset]! & 0xc0) === 0x80) end--;
  if (end === offset && end < total) throw new GatewayError("invalid_request", `${source}: limit is too small for the next UTF-8 character`);
  return { offset, bytes: total, text: window.subarray(0, end - offset).toString("utf8"), nextOffset: end < total ? end : null };
}
