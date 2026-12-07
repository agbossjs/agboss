import type { FieldSpec } from "../../dto/types.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { KeptPart } from "./kept.js";
import type { SurrogateStream } from "./stream.js";

/** A generator the project gives for one field (`Dto.field`): its value is checked like any other. */
export type FieldSurrogateGenerator = (facts: {
  readonly dto: string;
  readonly field: string;
  readonly stream: SurrogateStream;
}) => unknown;

/** What a field's surrogate is made of. */
export interface FieldSurrogateInput {
  readonly dto: string;
  readonly field: FieldSpec;
  /** The id of the PiiKind the field stands for, or the field's own label. */
  readonly kindId: string;
  readonly stream: SurrogateStream;
  readonly kept?: KeptPart | undefined;
  readonly custom?: FieldSurrogateGenerator | undefined;
}

/** A surrogate that cannot be made for a pattern the subset does not cover. */
export const PATTERN_UNSUPPORTED = "eval.surrogate-pattern-unsupported";
/** A surrogate that cannot be made for a field: no value fits it. */
export const FIELD_UNSUPPORTED = "eval.surrogate-field-unsupported";

/** The error of a field no surrogate can be made for: the code, the DTO and the field, never a value. */
export const failed = (code: string, input: FieldSurrogateInput, reason: string): never => {
  throw new ConfigError.EvalCase({
    message: `[${code}] ${input.dto}.${input.field.name}: ${reason}`,
  });
};
