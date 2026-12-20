import { invalidDto, pathOf } from "../../dto/errors.js";
import { strictMatchOf, validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import type { InputFieldShape } from "../decorators/declaration.js";
import { Wrapper, type ListWrapper } from "../dto-wrappers.js";
import type { VariantElement } from "./records.js";

/**
 * The answer to the ask for a missing required input (#1571), validated as the node's field is: a person's answer
 * is the value of the field itself — a DTO, a `listOf(…)` (a polymorphic list's items told apart by their strict
 * schema and wrapped as the scope keeps them), or the current value of a `historyOf(…)`. A value that does not fit
 * is `ValidationError.DtoInvalid`, so the pause stays pending and the respondent can try again.
 */

/** The names of a list's classes, as an error names the list. */
const listLabel = (list: ListWrapper): string =>
  `listOf(${list.variants.map((dto) => dto.name).join(", ")})`;

/** One item of a list as the scope keeps it: the item validated as its class, wrapped when the list is polymorphic. */
function itemOf(list: ListWrapper, item: unknown, index: number): unknown {
  const [only, ...others] = list.variants;
  if (others.length === 0) return validate(only, item);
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
  const element: VariantElement = { variant: dto.name, value: validate(dto, item) };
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
  if (typeof shape === "function") return validate(shape, decision);
  switch (shape.kind) {
    case Wrapper.History:
      return validate(shape.dto, decision);
    case Wrapper.Optional:
      return missingInputValueOf(shape.inner, decision);
    default:
      return listValueOf(shape, decision);
  }
}
