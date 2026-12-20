import type { DtoClass } from "../../dto/types.js";
import {
  isListWrapper,
  isOneOfWrapper,
  isOptionalWrapper,
  type OutputShape,
  type ValueShape,
} from "../../flow/dto-wrappers.js";
import type { WorkflowStartInput } from "../../flow/decorators/workflow-start.js";
import { dtoValuesWith, type FuzzDtoOptions } from "./dto-generator.js";
import type { FuzzRng } from "./fuzz-rng.js";

/**
 * Values of the shapes a flow carries (#1623): a start's input, a step's output — a DTO, a
 * `listOf(…)`, a `oneOf(…)` (one variant, the one a branch wants), an `optional(…)` — each made of
 * `generateDtoValues` values picked by the path's own generator.
 */

/** What a step gives: the class it answers with (`undefined` for no output) and the value. */
export interface ShapedValue {
  readonly dto: DtoClass | undefined;
  readonly value: unknown;
  readonly isList: boolean;
}

/** How many items a list output has when nothing asks for a length. */
const DEFAULT_ITEMS = 2;

/** Whether a shape is a DTO class itself (a wrapper is a plain object). */
const isClass = (shape: unknown): shape is DtoClass => typeof shape === "function";

/**
 * How a path picks among a DTO's generated values: `cursor` — the path's index — walks them in
 * order, so the paths of a run meet every boundary value in turn; without it a seeded pick.
 */
export interface ValueOptions extends FuzzDtoOptions {
  readonly cursor?: number | undefined;
}

/** The value at `cursor` (cycled), else a seeded one. */
function pickOf<T>(values: readonly T[], rng: FuzzRng, cursor: number | undefined): T {
  const at = cursor === undefined ? rng.int(0, values.length - 1) : cursor % values.length;
  const value = values[at];
  if (value === undefined) throw new RangeError("no value to pick");
  return value;
}

/** One value of `dto` among its generated ones. */
function oneValueOf(dto: DtoClass, rng: FuzzRng, options: ValueOptions): unknown {
  return pickOf(dtoValuesWith(dto, rng, options), rng, options.cursor);
}

/** `length` values of `dto` (the generated ones cycled, from a seeded offset). */
function listValuesOf(
  dto: DtoClass,
  length: number,
  rng: FuzzRng,
  options: ValueOptions,
): unknown[] {
  const values = dtoValuesWith(dto, rng, options);
  const offset = options.cursor ?? rng.int(0, values.length - 1);
  return Array.from({ length }, (_, at) => values[(at + offset) % values.length]);
}

/** The class of `shape` a step answers with: the `variant` asked for, else a seeded one. */
function classOf(shape: OutputShape, rng: FuzzRng, variant?: string): DtoClass {
  if (isClass(shape)) return shape;
  const variants = shape.variants;
  return variants.find((dto) => dto.name === variant) ?? rng.pick(variants);
}

/**
 * A value of a step's output: `variant` picks a `oneOf` branch by class name, `items` a list's length.
 * No output → `undefined`.
 */
export function outputValueOf(
  shape: OutputShape | undefined,
  rng: FuzzRng,
  options: ValueOptions,
  wanted: { readonly variant?: string | undefined; readonly items?: number | undefined } = {},
): ShapedValue {
  if (shape === undefined) return { dto: undefined, value: undefined, isList: false };
  if (isListWrapper(shape)) {
    const dto = classOf(isOneOfWrapper(shape.element) ? shape.element : shape.variants[0], rng);
    const value = listValuesOf(dto, wanted.items ?? DEFAULT_ITEMS, rng, options);
    return { dto, value, isList: true };
  }
  const dto = classOf(shape, rng, wanted.variant);
  return { dto, value: oneValueOf(dto, rng, options), isList: false };
}

/** A value of a field of a start's map input. */
function fieldValueOf(shape: ValueShape, rng: FuzzRng, options: ValueOptions): unknown {
  if (isOptionalWrapper(shape)) return fieldValueOf(shape.inner, rng, options);
  return outputValueOf(shape, rng, options).value;
}

/** A start's input: a DTO, a list of one, or a map of fields. */
export function startInputOf(
  input: WorkflowStartInput,
  rng: FuzzRng,
  options: ValueOptions,
): unknown {
  if (isClass(input) || isListWrapper(input)) return outputValueOf(input, rng, options).value;
  return Object.fromEntries(
    Object.entries(input).map(([name, shape]) => [
      name,
      fieldValueOf(shape, rng.fork(`input:${name}`), options),
    ]),
  );
}
