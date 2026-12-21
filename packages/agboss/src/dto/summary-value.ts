import { createHmac } from "node:crypto";
import type { FieldSpec } from "./types.js";

/**
 * What replaces a heavy field in what an observer keeps (#1689): its kind, how many items, how many bytes the JSON of it is
 * and, when the application has a key to make one under, a keyed digest of it (`hmac`). The value it is made of is the one the
 * masks left (`redact.ts` masks a field's nested `sensitive` values first), never the raw one.
 */

/** What a summary is made under: the key (none: no digest is shown) and the tenant it is scoped to. */
export interface SummaryScope {
  /** The key of `PiiKeyPurpose.FieldSummary` below the application's `anonymisationSecret`, else `piiSecret`; none without either. */
  readonly key: Buffer | undefined;
  /** The tenant the digest is bound to: the same value in another tenant has another digest. */
  readonly tenantId: string;
}

/** What replaces a field's value. */
export interface FieldSummary {
  readonly $summary: "list" | "text" | "object";
  /** What a list holds or a nested field is: a DTO's name or a scalar's kind. */
  readonly itemType?: string;
  /** How many items a list had. */
  readonly count?: number;
  /** The UTF-8 size of the value's canonical JSON. */
  readonly bytes: number;
  /** The HMAC-SHA256 (hex) of the value's canonical JSON under the tenant-scoped key; absent without a key. */
  readonly hmac?: string;
}

/** The prefix of what the digest covers: its scheme, so another use of the key never gives the same digest. */
const DIGEST_INPUT = "agboss:summary:v1\0";

const itemTypeOf = (field: FieldSpec): string | undefined => {
  const { element } = field;
  if (element === undefined) return undefined;
  if (element.kind === "dto") return element.dto.name;
  return element.kind === "scalar" ? element.scalar : "enum";
};

/** `value` with the keys of every object sorted: the same data is the same text whatever order its keys were made in. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return (value as readonly unknown[]).map(sorted);
  if (typeof value !== "object" || value === null) return value;
  const fields = value as Readonly<Record<string, unknown>>;
  // the default order of `sort` is by UTF-16 code unit, the same on every machine
  return Object.fromEntries(
    Object.keys(fields)
      .sort()
      .map((key) => [key, sorted(fields[key])]),
  );
}

/** The canonical JSON of `value`: keys in order, `null` for what JSON cannot write. */
export function canonicalJsonOf(value: unknown): string {
  // `JSON.stringify(undefined)` is undefined at run time, whatever its type says
  const written: unknown = JSON.stringify(sorted(value));
  return typeof written === "string" ? written : "null";
}

/** The summary of `value`, the value of `field`, under `scope`. */
export function summaryOf(field: FieldSpec, value: unknown, scope: SummaryScope): FieldSummary {
  const json = canonicalJsonOf(value);
  const itemType = itemTypeOf(field);
  const common = {
    ...(itemType === undefined ? {} : { itemType }),
    bytes: Buffer.byteLength(json),
    ...(scope.key === undefined
      ? {}
      : {
          hmac: createHmac("sha256", scope.key)
            .update(`${DIGEST_INPUT}${scope.tenantId}\0${json}`)
            .digest("hex"),
        }),
  };
  if (Array.isArray(value)) return { $summary: "list", ...common, count: value.length };
  return { $summary: typeof value === "string" ? "text" : "object", ...common };
}
