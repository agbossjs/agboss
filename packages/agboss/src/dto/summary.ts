import { createHash } from "node:crypto";
import { fieldsOf } from "./metadata.js";
import { isDtoOrPlainObject, isWalkable, likeOriginal } from "./plain.js";
import type { DtoClass, FieldSpec } from "./types.js";

/**
 * `{ observability: "summary" }` on a DTO field (#1689): what the history, a span, a log or an operator stream shows of a
 * heavy field in place of its value — its kind, how many items, how many bytes the JSON of it is, and its SHA-256, so two
 * runs' fields can be told equal without either being kept. The projection never touches the scope a node reads, a checkpoint
 * or a stored output: it is made on the copy an observer gets.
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

/** Whether a DTO, or one nested in it, has a field shown as a summary; a cycle is walked once. */
export const hasSummaryFields = (dto: DtoClass): boolean => summaryBelow(dto, new Set());

function summaryBelow(dto: DtoClass, seen: Set<DtoClass>): boolean {
  if (seen.has(dto)) return false;
  seen.add(dto);
  return fieldsOf(dto).some(
    (field) =>
      field.settings.observability === "summary" ||
      (field.element?.kind === "dto" && summaryBelow(field.element.dto, seen)),
  );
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

/** The field's value, or its summary when the field is marked and has a value. */
function shown(field: FieldSpec, value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (field.settings.observability === "summary") return summaryOf(field, value);
  const { element } = field;
  if (element?.kind !== "dto") return value;
  return Array.isArray(value)
    ? value.map((item: unknown) => summarisedDto(element.dto, item))
    : summarisedDto(element.dto, value);
}

/**
 * `value`, a value of `dto`, with every field marked `summary` — nested and listed DTOs included — as its summary; a copy:
 * a hydrated value keeps its prototype and the original is never changed. Anything but an object stays.
 */
export function summarisedDto(dto: DtoClass, value: unknown): unknown {
  if (!isWalkable(value) || !isDtoOrPlainObject(value)) return value;
  const fields = new Map(fieldsOf(dto).map((field) => [field.name, field]));
  return likeOriginal(
    value,
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const field = fields.get(key);
        return [key, field === undefined ? item : shown(field, item)];
      }),
    ),
  );
}

/** The class of a hydrated DTO (#1288): its prototype's `constructor`, when the prototype is marked as a DTO's. */
function dtoClassOf(value: Record<string, unknown>): DtoClass | undefined {
  if (!isDtoOrPlainObject(value)) return undefined;
  const proto = Object.getPrototypeOf(value) as { constructor?: unknown } | null;
  if (proto === null || proto === Object.prototype) return undefined;
  return typeof proto.constructor === "function" ? (proto.constructor as DtoClass) : undefined;
}

/** A hydrated DTO's entries and every other walkable object's, each walked: what an object holds may be a DTO of its own. */
function walkedEntries(
  data: Record<string, unknown>,
  seen: WeakSet<object>,
): Record<string, unknown> {
  seen.add(data);
  return likeOriginal(
    data,
    Object.fromEntries(
      Object.entries(data).map(([key, item]) => [key, summarisedForObservers(item, seen)]),
    ),
  );
}

/**
 * `data` as an observer shows it (#1689): every hydrated DTO in it, at any depth, with its `observability: "summary"` fields as
 * their summary — a log line, a span attribute, an observer event, an operator frame carry the live values of a run, whose
 * classes say which fields are heavy, with no wiring by the caller. A copy: the run's values are never changed. What is no DTO
 * (a plain value of the stored record, a message, a file) passes through for the walks that mask it.
 */
export function summarisedForObservers(data: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof data !== "object" || data === null || seen.has(data)) return data;
  if (Array.isArray(data)) {
    seen.add(data);
    return (data as readonly unknown[]).map((item) => summarisedForObservers(item, seen));
  }
  if (!isWalkable(data) || !isDtoOrPlainObject(data)) return data;
  const dto = dtoClassOf(data);
  return dto !== undefined && hasSummaryFields(dto)
    ? summarisedDto(dto, data)
    : walkedEntries(data, seen);
}
