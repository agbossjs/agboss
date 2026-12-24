import { hasSensitiveFields, maskedDtoValue, type FieldMask } from "../dto/redact.js";
import { strictMatchOf } from "../dto/schema.js";
import { FileDto } from "../dto/standard/file.js";
import { hasSummaryFields } from "../dto/summary.js";
import type { SummaryScope } from "../dto/summary-value.js";
import type { DtoClass } from "../dto/types.js";

/** The classes of a graph with a `sensitive` field, and those that also have a summary field (#1689), once per graph's index. */
const classesOfGraph = new WeakMap<
  object,
  { readonly sensitive: readonly DtoClass[]; readonly summarised: readonly DtoClass[] }
>();

const classesOf = (classes: readonly DtoClass[]) => ({
  sensitive: classes.filter(hasSensitiveFields),
  summarised: classes.filter((dto) => hasSensitiveFields(dto) || hasSummaryFields(dto)),
});

function sensitiveClassesOf(
  dtos: ReadonlyMap<string, DtoClass>,
  summary: SummaryScope | undefined,
): readonly DtoClass[] {
  const known = classesOfGraph.get(dtos) ?? classesOf([...dtos.values()]);
  classesOfGraph.set(dtos, known);
  return summary === undefined ? known.sensitive : known.summarised;
}

/**
 * A value a record keeps of a run's data (#1586: a child's scope, an action's input and output, an A2A call's
 * input and output) as it is stored: every part of it that is, strictly, a value of a DTO of `dtos` with a `sensitive`
 * field — at any depth, in a list or a field map, a `oneOf` element too — with those fields through `mask`. What no
 * such class accepts stays as it is: the observability policies read it next, as they read the rest of the record.
 * With `summary` the fields marked `observability: "summary"` are shown as their summary too (#1689).
 */
export function maskedSensitiveValue(
  dtos: ReadonlyMap<string, DtoClass>,
  value: unknown,
  mask: FieldMask,
  summary?: SummaryScope,
): unknown {
  const classes = sensitiveClassesOf(dtos, summary);
  if (classes.length === 0) return value;
  const walk = (part: unknown): unknown => {
    if (Array.isArray(part)) return (part as readonly unknown[]).map(walk);
    if (typeof part !== "object" || part === null) return part;
    const dto = strictMatchOf(classes, part);
    if (dto !== undefined) return maskedDtoValue(dto, part, mask, FileDto, summary);
    return Object.fromEntries(Object.entries(part).map(([key, item]) => [key, walk(item)]));
  };
  return walk(value);
}
