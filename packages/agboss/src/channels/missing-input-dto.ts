import { recordField } from "../dto/metadata.js";
import type { DtoClass } from "../dto/types.js";
import { METADATA_KEY } from "../polyfills/symbol-metadata.js";
import { HoldMissingInputSuppliedDto } from "./hold-targets.js";
import { descriptionOf, dtosOf, type MissingInputField } from "./missing-input-format.js";

/**
 * The answer DTO a model interpreter of the ask for missing inputs is given: a field per missing field, each its own
 * live DTO (or a list of it). `undefined` when a field is a list of several classes: no one schema says which an item
 * is, so a model is not asked to guess it.
 */
export function missingInputsDtoOf(fields: readonly MissingInputField[]): DtoClass | undefined {
  // named as the ask's own output: what the answer tool is named after, and a test's `replyWith(…)` names
  class MissingInputsDto extends HoldMissingInputSuppliedDto {}
  const metadata = Object.create(null) as DecoratorMetadataObject;
  Object.defineProperties(MissingInputsDto, {
    name: { value: HoldMissingInputSuppliedDto.name },
    [METADATA_KEY]: { value: metadata },
  });
  for (const { name, shape } of fields) {
    const { dtos, isList } = dtosOf(shape);
    const [dto, ...others] = dtos;
    if (dto === undefined || others.length > 0) return undefined;
    recordField(metadata, {
      name,
      kind: isList ? "list-of" : "nested",
      optional: false,
      settings: { prompt: descriptionOf(shape) },
      element: { kind: "dto", dto },
      isPrivate: false,
    });
  }
  return MissingInputsDto;
}
