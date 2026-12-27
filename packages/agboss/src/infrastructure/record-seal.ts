import { timingSafeEqual } from "node:crypto";
import { sortedJson } from "../flow/runtime/json.js";
import { PiiKeyPurpose, purposeDigestOf } from "../pii/key-hierarchy.js";
import type { ExecutionHistoryRecord } from "./execution-history-types.js";
import { executionHistoryRecordOfJson } from "./stored-history.js";

/**
 * The seal of an exported record (#1621): an HMAC of all of it, of the environment that exported it and of the owner of its
 * thread, under a key of its own below the application's `piiSecret`. An export is a file anybody can edit; the seal says the
 * application wrote it as it stands, so a live fork may start from it. It hides nothing. The owner is in the seal only, not in
 * the file: whoever checks it has to know them.
 */

/** A record of an export (`agboss executions export`): with its seal when the application has a `piiSecret`. */
export interface ExportedExecutionRecord extends ExecutionHistoryRecord {
  readonly seal?: string | undefined;
}

/** The keys a seal is checked under: the application's, and the one it rotates from. */
export interface RecordSealKeys {
  readonly key: string;
  readonly previousKey?: string | undefined;
}

/** What a seal covers besides the record. */
export interface RecordSealScope {
  /** The profiles the application runs under (`environmentNameOf`): two that share a secret do not take each other's records. */
  readonly environment: string;
  /** The owner of the record's thread; `undefined` for a thread without one. */
  readonly ownerId: string | undefined;
}

/** The name of an environment: the profiles it was opened under, `base` for none. */
export const environmentNameOf = (profiles: readonly string[]): string =>
  profiles.length === 0 ? "base" : profiles.join("+");

const jsonOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** The record as a reader of the export gets it, and the one text of it and its scope; `undefined` for what is no whole record. */
function canonicalOf(
  record: ExecutionHistoryRecord,
  { environment, ownerId }: RecordSealScope,
): { readonly record: ExecutionHistoryRecord; readonly text: string } | undefined {
  try {
    const read = executionHistoryRecordOfJson(jsonOf(record));
    // through JSON once more: the reader makes dates of some fields, and a date has no keys to sort
    const text = sortedJson(jsonOf({ record: read, environment, ownerId: ownerId ?? null }));
    return { record: read, text };
  } catch {
    // not a whole record
  }
  return undefined;
}

const digestOf = (text: string, key: string): string =>
  purposeDigestOf(key, PiiKeyPurpose.RecordSeal, text);

/** The seal of `record` under the application's key; `undefined` for a record its own reader refuses. */
export function sealOfRecord(
  record: ExecutionHistoryRecord,
  key: string,
  scope: RecordSealScope,
): string | undefined {
  const canonical = canonicalOf(record, scope);
  return canonical && digestOf(canonical.text, key);
}

const isSame = (given: string, expected: string): boolean => {
  const [left, right] = [Buffer.from(given), Buffer.from(expected)];
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * The record a seal vouches for, as it was checked: a copy with nothing in it the seal does not cover. `undefined` when it has
 * no seal, or one that is not this application's for these very values, this environment and this owner.
 */
export function vouchedRecordOf(
  given: ExportedExecutionRecord,
  { key, previousKey }: RecordSealKeys,
  scope: RecordSealScope,
): ExecutionHistoryRecord | undefined {
  const { seal, ...rest } = given;
  if (typeof seal !== "string") return undefined;
  const canonical = canonicalOf(rest, scope);
  if (canonical === undefined) return undefined;
  const keys = previousKey === undefined ? [key] : [key, previousKey];
  const isVouched = keys.some((one) => isSame(seal, digestOf(canonical.text, one)));
  return isVouched ? canonical.record : undefined;
}

/** A record of an export from the parsed JSON of its line, its seal kept: read whole, or unreadable (ids, field). */
export function exportedRecordOfJson(value: unknown): ExportedExecutionRecord {
  const record = executionHistoryRecordOfJson(value);
  const seal: unknown = (value as { readonly seal?: unknown }).seal;
  return typeof seal === "string" ? { ...record, seal } : record;
}
