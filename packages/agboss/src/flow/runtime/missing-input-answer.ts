import { ValidationError } from "../../core/error-families/effect-errors.js";
import { droppedKeysOf } from "../../dto/dropped-keys.js";
import { invalidDto, pathOf, type DtoIssue } from "../../dto/errors.js";
import { strictMatchOf, validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import type { InputFieldShape } from "../decorators/declaration.js";
import { Wrapper, type ListWrapper } from "../dto-wrappers.js";
import type { ResolvedField } from "../analyse/fields.js";
import type { VariantElement } from "./records.js";

/**
 * The answer to the ask for a node's missing required inputs (#1571): an object keyed by the missing fields' names,
 * each value validated as the node's field is — the value of the field itself — a DTO, a `listOf(…)` (a polymorphic list's items told apart by their strict
 * schema and wrapped as the scope keeps them), or the current value of a `historyOf(…)`. A value that does not fit
 * is `ValidationError.DtoInvalid`, so the pause stays pending and the respondent can try again.
 */

/** The names of a list's classes, as an error names the list. */
const listLabel = (list: ListWrapper): string =>
  `listOf(${list.variants.map((dto) => dto.name).join(", ")})`;

/**
 * `value` as `dto` has it, every key kept (#688, #1571): a key the DTO does not have, at any depth, is refused — dropped, a
 * misspelt `currency` would leave the default to be paid.
 */
function wholeValueOf(dto: DtoClass, value: unknown, at: readonly number[] = []): unknown {
  const valid = validate(dto, value);
  const dropped = droppedKeysOf(value, valid, at);
  if (dropped.length === 0) return valid;
  throw invalidDto({
    dto: dto.name,
    issues: dropped.map((path) => ({ path: pathOf(path), reason: "is no field of it" })),
  });
}

/** One item of a list as the scope keeps it: the item validated as its class, wrapped when the list is polymorphic. */
function itemOf(list: ListWrapper, item: unknown, index: number): unknown {
  const [only, ...others] = list.variants;
  if (others.length === 0) return wholeValueOf(only, item, [index]);
  const dto: DtoClass | undefined = strictMatchOf(list.variants, item);
  if (dto === undefined)
    throw invalidDto({
      dto: listLabel(list),
      issues: [
        {
          path: pathOf([index]),
          reason: `is none of ${list.variants.map((variant) => variant.name).join(", ")}`,
        },
      ],
    });
  const element: VariantElement = { variant: dto.name, value: wholeValueOf(dto, item, [index]) };
  return element;
}

/** A list's value: an array, each item valid. */
function listValueOf(list: ListWrapper, decision: unknown): readonly unknown[] {
  if (!Array.isArray(decision))
    throw invalidDto({
      dto: listLabel(list),
      issues: [{ path: pathOf([]), reason: "must be a list" }],
    });
  return (decision as readonly unknown[]).map((item, index) => itemOf(list, item, index));
}

/**
 * The value the scope keeps for a field of this shape, from a person's answer; throws `ValidationError.DtoInvalid`
 * when the answer does not fit it.
 */
export function missingInputValueOf(shape: InputFieldShape, decision: unknown): unknown {
  if (typeof shape === "function") return wholeValueOf(shape, decision);
  switch (shape.kind) {
    case Wrapper.History:
      return wholeValueOf(shape.dto, decision);
    case Wrapper.Optional:
      return missingInputValueOf(shape.inner, decision);
    default:
      return listValueOf(shape, decision);
  }
}

/** The name the issues of a keyed answer give it. */
const ANSWER_LABEL = "the answer to the missing inputs";

/** A field's issues as the keyed answer has them: under the field's name. */
function issuesOfField(name: string, error: unknown): readonly DtoIssue[] {
  if (!(error instanceof ValidationError.DtoInvalid)) throw error;
  return error.issues.map((issue) => ({
    path: issue.path === "(root)" ? name : `${name}.${issue.path}`,
    reason: issue.reason,
  }));
}

/**
 * The values the scope keeps for the missing `fields`, from a person's answer `{ [field]: value }`: each value
 * validated against its field's live shape, every field answered and nothing else named. Throws
 * `ValidationError.DtoInvalid` with every issue found, under the field it belongs to.
 */
export function missingInputsValueOf(
  fields: readonly Pick<ResolvedField, "name" | "shape">[],
  decision: unknown,
): Readonly<Record<string, unknown>> {
  if (typeof decision !== "object" || decision === null || Array.isArray(decision))
    throw invalidDto({
      dto: ANSWER_LABEL,
      issues: [{ path: pathOf([]), reason: "must be an object keyed by the missing fields" }],
    });
  const given = decision as Readonly<Record<string, unknown>>;
  const names = new Set(fields.map((field) => field.name));
  const issues: DtoIssue[] = Object.keys(given)
    .filter((key) => !names.has(key))
    .map((key) => ({ path: key, reason: "is no missing field of the node" }));
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.hasOwn(given, field.name)) {
      issues.push({ path: field.name, reason: "is missing" });
      continue;
    }
    try {
      values[field.name] = missingInputValueOf(field.shape, given[field.name]);
    } catch (error) {
      issues.push(...issuesOfField(field.name, error));
    }
  }
  if (issues.length > 0) throw invalidDto({ dto: ANSWER_LABEL, issues });
  return values;
}
