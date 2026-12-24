import { invalidDto, pathOf } from "./errors.js";
import { validate } from "./schema.js";
import type { DtoClass } from "./types.js";

/** Where a value sits in what was given: the keys and indexes down to it. */
type KeyPath = readonly (string | number)[];

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The paths of `raw` the validated `parsed` does not have: keys a schema dropped, at any depth. */
export function droppedKeysOf(raw: unknown, parsed: unknown, at: KeyPath = []): readonly KeyPath[] {
  const dropped: KeyPath[] = [];
  if (Array.isArray(raw) && Array.isArray(parsed))
    raw.forEach((item, index) =>
      dropped.push(...droppedKeysOf(item, parsed[index], [...at, index])),
    );
  else if (isPlainObject(raw) && isPlainObject(parsed))
    for (const [key, item] of Object.entries(raw)) {
      // a key given as `undefined` says nothing, so nothing is lost with it
      if (item === undefined) continue;
      if (Object.hasOwn(parsed, key))
        dropped.push(...droppedKeysOf(item, parsed[key], [...at, key]));
      else dropped.push([...at, key]);
    }
  return dropped;
}

/**
 * `value` as `dto` has it, every key kept (#688, #1571, #1520): a key the DTO does not have, at any depth, is refused — dropped,
 * a misspelt `currency` would leave the default to be paid. For what comes from outside; a value the framework recorded is
 * read with `validate`, so one that an earlier build wrote stays readable. `at`: where the value sits in what was given.
 */
export function wholeValueOf<T extends object>(
  dto: DtoClass<T>,
  value: unknown,
  at: KeyPath = [],
): T {
  const valid = validate(dto, value);
  const dropped = droppedKeysOf(value, valid, at);
  if (dropped.length === 0) return valid;
  throw invalidDto({
    dto: dto.name,
    issues: dropped.map((path) => ({ path: pathOf(path), reason: "is no field of it" })),
  });
}
