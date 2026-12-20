import { createHash } from "node:crypto";
import type { FieldSpec } from "./types.js";

/**
 * What replaces a heavy field in what an observer keeps (#1689): its kind, how many items, how many bytes the JSON of it is,
 * and its SHA-256. The value it is made of is the one the masks left (`redact.ts` masks a field's nested `sensitive` values
 * first), never the raw one.
 */

/** What replaces a field's value. */
export interface FieldSummary {
  readonly $summary: "list" | "text" | "object";
  /** What a list holds or a nested field is: a DTO's name or a scalar's kind. */
  readonly itemType?: string;
  /** How many items a list had. */
  readonly count?: number;
  /** The UTF-8 size of the value's JSON. */
  readonly bytes: number;
  /** The SHA-256 (hex) of the value's JSON. */
  readonly sha256: string;
}

const itemTypeOf = (field: FieldSpec): string | undefined => {
  const { element } = field;
  if (element === undefined) return undefined;
  if (element.kind === "dto") return element.dto.name;
  return element.kind === "scalar" ? element.scalar : "enum";
};

/** The summary of `value`, the value of `field`. */
export function summaryOf(field: FieldSpec, value: unknown): FieldSummary {
  // `JSON.stringify(undefined)` is undefined at run time, whatever its type says
  const written: unknown = JSON.stringify(value);
  const json = typeof written === "string" ? written : "null";
  const itemType = itemTypeOf(field);
  const common = {
    ...(itemType === undefined ? {} : { itemType }),
    bytes: Buffer.byteLength(json),
    sha256: createHash("sha256").update(json).digest("hex"),
  };
  if (Array.isArray(value)) return { $summary: "list", ...common, count: value.length };
  return { $summary: typeof value === "string" ? "text" : "object", ...common };
}
