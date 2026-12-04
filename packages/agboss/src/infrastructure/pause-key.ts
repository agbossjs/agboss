import { createHash } from "node:crypto";

/**
 * A pause as a metric, a log or an error names it where its id may not appear (I14): the first 128
 * bits of the SHA-256 of the tenant, a NUL and the pause id, in hex — one-way, so it answers nothing.
 * Neither part can hold a NUL (the key-text rules).
 */
export const pauseKeyOf = (tenantId: string, pauseId: string): string =>
  createHash("sha256").update(`${tenantId}\0${pauseId}`).digest("hex").slice(0, 32);

/** The key of the pause a raw row is of, for an error to name (#1230); none when its columns are no text. */
export const pauseKeyOfColumns = (
  columns: Readonly<Record<string, unknown>>,
): string | undefined =>
  typeof columns.tenant_id === "string" && typeof columns.pause_id === "string"
    ? pauseKeyOf(columns.tenant_id, columns.pause_id)
    : undefined;
