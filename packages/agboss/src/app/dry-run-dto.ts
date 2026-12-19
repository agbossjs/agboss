import { fieldsOf } from "../dto/metadata.js";
import { FileDto } from "../dto/standard/file.js";
import type { DtoClass, FieldSpec } from "../dto/types.js";
import {
  isListWrapper,
  isOneOfWrapper,
  isOptionalWrapper,
  type ListElementShape,
  type OutputShape,
  type ReturnedShape,
} from "../flow/dto-wrappers.js";
import { fieldSurrogateOf } from "../pii/surrogate/fields.js";
import { surrogateStreamOf, type SurrogateStream } from "../pii/surrogate/stream.js";

/**
 * The answer of a write nobody stubbed (#1620, ADR-0046, tier 4): a value of the component's own
 * output DTO, made field by field with the same engine that makes surrogates for masked history
 * (`fieldSurrogateOf`, #885) — the same shape and the same seed give the same value, and every
 * value fits the field's own limits. It is plain data: the caller validates and hydrates it like
 * any other output of the component.
 *
 * - an `optional` field is left out unless it has a default or an example;
 * - a `@List` holds `minItems ?? 1` elements; a `@Nested` field is its DTO, synthesized in turn;
 * - a `oneOf` is its first variant; a `FileDto` is one tiny inline file.
 */

/** Past this depth a self-referencing DTO is cut: an optional field has already been left out. */
const MAX_DEPTH = 12;

function streamOf(seed: string, path: string): SurrogateStream {
  return surrogateStreamOf(`dry-run:${seed}`, path);
}

const isFileDto = (dto: DtoClass): boolean => Object.is(dto, FileDto);

function fileValue(): unknown {
  return FileDto.fromBytes(new Uint8Array([0x64, 0x72, 0x79]), {
    mediaType: "application/octet-stream",
    filename: "dry-run.bin",
  });
}

/** What a list or nested field holds: the decorators give every one its element, so a field with none is no field of theirs. */
export function elementOf(field: FieldSpec): NonNullable<FieldSpec["element"]> {
  if (field.element === undefined)
    throw new TypeError(`${field.name} is a ${field.kind} field with no element`);
  return field.element;
}

function elementValue(
  field: FieldSpec,
  dtoName: string,
  seed: string,
  path: string,
  depth: number,
): unknown {
  const element = elementOf(field);
  if (element.kind === "dto") return dtoValue(element.dto, seed, path, depth + 1);
  if (element.kind === "enum") return element.values[0];
  const stream = streamOf(seed, path);
  const scalarField: FieldSpec = { ...field, kind: element.scalar, element: undefined };
  return fieldSurrogateOf({ dto: dtoName, field: scalarField, kindId: element.scalar, stream });
}

function hasStandIn(field: FieldSpec): boolean {
  return field.settings.default !== undefined || field.settings.example !== undefined;
}

function listValue(
  field: FieldSpec,
  dtoName: string,
  seed: string,
  path: string,
  depth: number,
): unknown[] {
  const count = Math.max(field.settings.minItems ?? 1, 1);
  const items: unknown[] = [];
  for (let index = 0; index < count; index += 1)
    items.push(elementValue(field, dtoName, seed, `${path}[${String(index)}]`, depth));
  return items;
}

function fieldValue(
  field: FieldSpec,
  dtoName: string,
  seed: string,
  path: string,
  depth: number,
): unknown {
  if (field.kind === "list-of") return listValue(field, dtoName, seed, path, depth);
  if (field.kind === "nested") return elementValue(field, dtoName, seed, path, depth);
  const stand = field.settings.example ?? field.settings.default;
  if (stand !== undefined) return stand;
  return fieldSurrogateOf({
    dto: dtoName,
    field,
    kindId: field.kind,
    stream: streamOf(seed, path),
  });
}

function dtoValue(dto: DtoClass, seed: string, path: string, depth: number): unknown {
  if (isFileDto(dto)) return fileValue();
  const result: Record<string, unknown> = {};
  for (const field of fieldsOf(dto)) {
    // a field a value was not asked for, and no stand-in: left out, which also ends a cycle
    if (field.optional && !hasStandIn(field)) continue;
    if (depth >= MAX_DEPTH) continue;
    result[field.name] = fieldValue(field, dto.name, seed, `${path}.${field.name}`, depth);
  }
  return result;
}

function elementShapeValue(element: ListElementShape, seed: string, index: number): unknown {
  const at = `$[${String(index)}]`;
  if (isOneOfWrapper(element)) return dtoValue(element.variants[0], seed, at, 0);
  return dtoValue(element, seed, at, 0);
}

/** The plain value of an output shape (a DTO, a list of them, a `oneOf`), the same for the same `seed`. */
export function synthesizedOutput(shape: OutputShape | ReturnedShape, seed: string): unknown {
  if (isOptionalWrapper(shape)) return synthesizedOutput(shape.inner, seed);
  if (isOneOfWrapper(shape)) return dtoValue(shape.variants[0], seed, "$", 0);
  if (isListWrapper(shape)) {
    // a list output holds one element: the smallest value the next step can read
    return [elementShapeValue(shape.element, seed, 0)];
  }
  return dtoValue(shape, seed, "$", 0);
}
