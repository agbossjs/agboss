import { isWalkable } from "../dto/plain.js";
import { hasAlikeMask, hasMaskLeft } from "../pii/mask-forms.js";

/**
 * What a mask left in a record, told strictly (#1621): a live fork sends its state on, so a text that only looks like a
 * placeholder counts as one. `fork-surrogates.ts` asks another question: which of them something can stand for.
 */

/** What a field kept as its summary holds in place of its value. */
export const SUMMARY = "$summary";

/** The paths under `path` at which `value` holds what a mask left. */
export function hiddenPaths(
  path: string,
  value: unknown,
  isLeft: (text: string) => boolean = hasMaskLeft,
): readonly string[] {
  if (typeof value === "string") return isLeft(value) ? [path] : [];
  if (Array.isArray(value))
    return value.flatMap((item: unknown, at) =>
      hiddenPaths(`${path}[${String(at)}]`, item, isLeft),
    );
  if (!isWalkable(value)) return [];
  if (SUMMARY in value) return [path];
  return Object.entries(value).flatMap(([field, item]) =>
    hiddenPaths(`${path}.${field}`, item, isLeft),
  );
}

/** Whether `value` holds something a mask made alike for two different values: equal texts prove nothing. */
export const isIndistinct = (value: unknown): boolean =>
  hiddenPaths("", value, hasAlikeMask).length > 0;
