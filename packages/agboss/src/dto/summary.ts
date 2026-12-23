import { fieldsOf } from "./metadata.js";
import { isDtoOrPlainObject, isWalkable, likeOriginal } from "./plain.js";
import { displayMask, maskedDtoValue } from "./redact.js";
import type { SummaryScope } from "./summary-value.js";
import type { DtoClass } from "./types.js";

/**
 * `{ observability: "summary" }` on a DTO field (#1689): what the history, a span, a log or an operator stream shows of a
 * heavy field in place of its value — its kind, how many items, how many bytes the JSON of it is, and — only when the application has an
 * `anonymisationSecret` or a `piiSecret` — a keyed HMAC-SHA256 of it (`hmac`, bound to the tenant), so two runs' fields can be told
 * equal without either being kept. The projection never touches the scope a node reads, a checkpoint
 * or a stored output: it is made on the copy an observer gets.
 */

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

/**
 * `value`, a value of `dto`, as an observer keeps it (#1689): every field marked `summary` — nested and listed DTOs included — as its
 * summary, made from what the display mask leaves (a nested `sensitive` field is its placeholder, a `sensitive` field that is
 * also summarised only a placeholder); a copy: a hydrated value keeps its prototype and the original is never changed.
 * Anything but an object stays.
 */
export const summarisedDto = (dto: DtoClass, value: unknown, scope: SummaryScope): unknown =>
  maskedDtoValue(dto, value, displayMask, undefined, scope);

/** The class of a value that is a hydrated DTO (#1288) or a plain object (`Object`): its prototype's `constructor`; none for a null prototype. */
const dtoClassOf = (value: object): DtoClass | undefined =>
  (Object.getPrototypeOf(value) as { readonly constructor?: DtoClass } | null)?.constructor;

/** A hydrated DTO's entries and every other walkable object's, each walked: what an object holds may be a DTO of its own. */
function walkedEntries(
  data: Record<string, unknown>,
  scope: SummaryScope,
  seen: WeakSet<object>,
): Record<string, unknown> {
  seen.add(data);
  const walked = likeOriginal(
    data,
    Object.fromEntries(
      Object.entries(data).map(([key, item]) => [key, summarisedForObservers(item, scope, seen)]),
    ),
  );
  // `seen` is the path from the top, not everything met: a value held twice (a diamond) is shown the same both times
  seen.delete(data);
  return walked;
}

/**
 * `data` as an observer shows it (#1689): every hydrated DTO in it, at any depth, with its `observability: "summary"` fields as
 * their summary — a log line, a span attribute, an observer event, an operator frame carry the live values of a run, whose
 * classes say which fields are heavy, with no wiring by the caller. A copy: the run's values are never changed. What is no DTO
 * (a plain value of the stored record, a message, a file) passes through for the walks that mask it.
 */
export function summarisedForObservers(
  data: unknown,
  scope: SummaryScope,
  seen = new WeakSet<object>(),
): unknown {
  // a value on the path from the top is left as it is: a cycle ends here (`has` of a primitive is `false`)
  if (seen.has(data as object)) return data;
  if (Array.isArray(data)) {
    seen.add(data);
    const walked = (data as readonly unknown[]).map((item) =>
      summarisedForObservers(item, scope, seen),
    );
    seen.delete(data);
    return walked;
  }
  if (!isWalkable(data) || !isDtoOrPlainObject(data)) return data;
  const dto = dtoClassOf(data);
  return dto !== undefined && hasSummaryFields(dto)
    ? summarisedDto(dto, data, scope)
    : walkedEntries(data, scope, seen);
}
