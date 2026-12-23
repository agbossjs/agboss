import { PiiActionKind, type MaskingPiiAction } from "../pii/actions.js";
import { kindPlaceholder, partReplaced } from "../pii/replacement.js";
import { fieldsOf } from "./metadata.js";
import { isWalkable, likeOriginal } from "./plain.js";
import { summaryOf, type SummaryScope } from "./summary-value.js";
import type { DtoClass, FieldSpec } from "./types.js";

/**
 * `sensitive: PiiAction.…` on a DTO field (#120 AC8): the field's value goes through its action
 * wherever it leaves the execution — to a model (the boundary makes the tokens), to a channel and
 * its logs (#202), to an observer. A sensitive field's label is its name in kebab case (`<author>`).
 */

/** What a sensitive field's value becomes: its action, its label and the value as text. */
export type FieldMask = (action: MaskingPiiAction, label: string, value: string) => string;

/** `userId` → `user-id`: the label of a sensitive field's placeholder or token. */
export const fieldLabelOf = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

/**
 * Where people see a value (a channel's request, a pending pause): one-way — a token field shows
 * as its placeholder, like `mask()`.
 */
export const displayMask: FieldMask = (action, label, value) =>
  action.kind === PiiActionKind.MaskPart
    ? partReplaced(value, action.part)
    : kindPlaceholder(label);

/** The DTO each object schema was built from (`schemaOf`), so a tool's input can be masked. */
const dtoOfSchema = new WeakMap<object, DtoClass>();

/** Remembers which DTO a schema was built from (internal: `objectSchemaOf`). */
export const rememberDtoOf = (schema: object, dto: DtoClass): void => {
  dtoOfSchema.set(schema, dto);
};

/** The DTO a schema was built from; none for a schema of its own (an MCP tool). */
export const dtoOf = (schema: object): DtoClass | undefined => dtoOfSchema.get(schema);

const isRecord = (value: unknown): value is Record<string, unknown> => isWalkable(value);

/** A field's value as the text its action reads; JSON has no form for a `bigint` that a class holds unchecked: its digits. */
export const fieldTextOf = (value: unknown): string => {
  if (typeof value === "string") return value;
  return typeof value === "bigint" ? value.toString() : JSON.stringify(value);
};

/**
 * What a summarised field's summary is made of (#1689): its value with the `sensitive` fields of the DTOs below it through the
 * display mask — so the count, the bytes and the hash tell nothing of a value a mask hides, and change when only such a value does not.
 */
function maskedBelow(
  field: FieldSpec,
  value: unknown,
  summary: SummaryScope,
  untouched?: DtoClass,
): unknown {
  const { element } = field;
  if (element?.kind !== "dto") return value;
  const masked = (item: unknown): unknown =>
    maskedDtoValue(element.dto, item, displayMask, untouched, summary);
  return Array.isArray(value) ? value.map(masked) : masked(value);
}

function maskedField(
  field: FieldSpec,
  value: unknown,
  mask: FieldMask,
  untouched?: DtoClass,
  summary?: SummaryScope,
): unknown {
  if (value === undefined || value === null) return value;
  const action = field.settings.sensitive;
  if (action !== undefined) return mask(action, fieldLabelOf(field.name), fieldTextOf(value));
  // what an observer keeps shows a heavy field as its summary (#1689); a stored output, a thread's memory and a channel keep it whole
  if (summary !== undefined && field.settings.observability === "summary")
    return summaryOf(field, maskedBelow(field, value, summary, untouched), summary);
  const element = field.element;
  if (element?.kind !== "dto") return value;
  return Array.isArray(value)
    ? value.map((item: unknown) => maskedDtoValue(element.dto, item, mask, untouched, summary))
    : maskedDtoValue(element.dto, value, mask, untouched, summary);
}

/** A DTO's fields with every `sensitive` one (nested and listed DTOs included) through `mask`. */
function maskedRecord(
  dto: DtoClass,
  value: Record<string, unknown>,
  mask: FieldMask,
  untouched?: DtoClass,
  summary?: SummaryScope,
): Record<string, unknown> {
  const fields = new Map(fieldsOf(dto).map((field) => [field.name, field]));
  return likeOriginal(
    value,
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const field = fields.get(key);
        return [
          key,
          field === undefined ? item : maskedField(field, item, mask, untouched, summary),
        ];
      }),
    ),
  );
}

/**
 * A DTO's value with every `sensitive` field through `mask`; anything but an object stays. `untouched`
 * is a DTO kept as it is wherever it is nested (a stored output's files: their bytes are the
 * file stores' and `withoutInlineBytes`', never a token). `summary` (a scope) also shows the fields marked
 * `observability: "summary"` as their summary (#1689): only for what an observer keeps.
 */
export const maskedDtoValue = (
  dto: DtoClass,
  value: unknown,
  mask: FieldMask,
  untouched?: DtoClass,
  summary?: SummaryScope,
): unknown =>
  isRecord(value) && dto !== untouched ? maskedRecord(dto, value, mask, untouched, summary) : value;

/** A DTO's value as people may see it: every `sensitive` field one-way masked. */
export const redactedDto = (dto: DtoClass, value: unknown): unknown =>
  maskedDtoValue(dto, value, displayMask);

/**
 * Tool arguments as they may be shown (#202): the fields the tool's input DTO marks `sensitive`
 * masked. Arguments of a schema not built from a DTO (an MCP tool) are returned as they are.
 */
export function redactedArguments(
  schema: object,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const dto = dtoOfSchema.get(schema);
  return dto === undefined ? args : maskedRecord(dto, args, displayMask);
}

/** Whether a DTO (or a nested one) has a `sensitive` field; a cycle is walked once (#1080). */
export const hasSensitiveFields = (dto: DtoClass): boolean => sensitiveBelow(dto, new Set());

function sensitiveBelow(dto: DtoClass, seen: Set<DtoClass>): boolean {
  if (seen.has(dto)) return false;
  seen.add(dto);
  return fieldsOf(dto).some(
    (field) =>
      field.settings.sensitive !== undefined ||
      (field.element?.kind === "dto" && sensitiveBelow(field.element.dto, seen)),
  );
}

/**
 * A DTO's value for logs and `$0` tests: every `sensitive` field one-way masked, nested DTOs and
 * DTO lists included — also on a plain object that was never hydrated. A value that is no object
 * masks to `{}`: nothing unmasked leaves.
 */
export const maskDto = <T extends object>(dto: DtoClass<T>, value: T): Record<string, unknown> =>
  isRecord(value) ? maskedRecord(dto, value, displayMask) : {};
