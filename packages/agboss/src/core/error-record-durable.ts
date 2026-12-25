import { errorCausesOf, walkErrors } from "./error-causes.js";
import type { ErrorRecord } from "./error-record.js";

/** JSON, as the stores keep it. */
export type DurableJson =
  | string
  | number
  | boolean
  | null
  | readonly DurableJson[]
  | { readonly [field: string]: DurableJson };

/** A durable error record: an `ErrorRecord` without its details. */
export type DurableErrorRecord = Readonly<Record<string, DurableJson>>;

const MAX_CAUSES = 32;

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isLineage = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((code: unknown) => typeof code === "string");

/** The durable form of a record. */
export function durableRecordOf(record: ErrorRecord): DurableErrorRecord {
  const chain = [
    ...errorCausesOf(record, { anyObject: true, limit: MAX_CAUSES + 1 }),
  ] as ErrorRecord[];
  return (
    chain.reduceRight<DurableErrorRecord | undefined>(
      (cause, { name, code, lineage, message }) => ({
        name,
        code,
        lineage: [...lineage],
        message,
        ...(cause === undefined ? {} : { cause }),
      }),
      undefined,
    ) ?? {
      name: record.name,
      code: record.code,
      lineage: [...record.lineage],
      message: record.message,
    }
  );
}

/** The record a durable value holds, its causes up to `MAX_CAUSES` deep; else `undefined`. */
export function errorRecordFromDurable(value: unknown): ErrorRecord | undefined {
  const walk = walkErrors(value, {
    anyObject: true,
    includeNonErrors: true,
    limit: MAX_CAUSES + 1,
  });
  if (walk.threw) return undefined;
  const valid: Omit<ErrorRecord, "cause">[] = [];
  for (const entry of walk.entries) {
    if (!isObject(entry)) return undefined;
    const { name, code, lineage, message } = entry;
    if (typeof name !== "string" || typeof code !== "string" || typeof message !== "string")
      return undefined;
    if (!isLineage(lineage)) return undefined;
    valid.push({ name, code, lineage: [...lineage], message });
  }
  return valid.reduceRight<ErrorRecord | undefined>(
    (cause, current) => (cause === undefined ? current : { ...current, cause }),
    undefined,
  );
}
