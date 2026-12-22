import type { FieldSettings } from "../../dto/types.js";
import { samplesOfPattern } from "./dto-regex.js";
import type { FuzzRng } from "./fuzz-rng.js";

/**
 * The values of the fields a number or a text bounds (#1623): a typical value first, then the edges
 * of the field's limits — a number's `min`, `max`, `0`, `±1`, next to the edges and halfway; a
 * text's least and greatest length and next to them, or a key's within its 200 characters; a
 * pattern's strings, its quantifiers at their least, their most and at random.
 */

/** The letters of a text and of a key (its safe set). */
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789 ";
const KEY_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:-";
/** The longest key (`KeyTextRule`). */
const MAX_KEY = 200;
/** The length of an unbounded text's longest value, and of its typical one. */
const TEXT_LONG = 256;
const TEXT_TYPICAL = 12;
/** How many strings of a pattern are offered. */
const PATTERN_SAMPLES = 8;
/** The range of a number that names no `min` / `max`. */
const NUMBER_RANGE = 1000;
/** A decimal's digits after the point. */
const DECIMAL_PLACES = 1000;

/** `length` characters of `alphabet`. */
export const wordOf = (rng: FuzzRng, length: number, alphabet: string): string =>
  Array.from({ length }, () => alphabet.charAt(rng.int(0, alphabet.length - 1))).join("");

/** The lengths a text field's bounds make interesting: a typical one, the least, the greatest, next to them. */
function lengthsOf(min: number, max: number | undefined): readonly number[] {
  const top = max ?? Math.max(min, TEXT_LONG);
  const typical = Math.min(Math.max(TEXT_TYPICAL, min), top);
  return [...new Set([typical, min, top, min + 1, top - 1])].filter(
    (length) => length >= min && length <= top,
  );
}

/** A text field's values: by its pattern, else by lengths over an alphabet (a key's is its safe set). */
export function textValues(settings: FieldSettings, rng: FuzzRng, isKey: boolean): unknown[] {
  const min = Math.max(settings.minLength ?? 0, isKey ? 1 : 0);
  const max = isKey ? Math.min(settings.maxLength ?? MAX_KEY, MAX_KEY) : settings.maxLength;
  if (settings.pattern !== undefined)
    return [
      ...samplesOfPattern(
        settings.pattern,
        rng,
        { minLength: min, maxLength: max },
        PATTERN_SAMPLES,
      ),
    ];
  const alphabet = isKey ? KEY_ALPHABET : ALPHABET;
  return lengthsOf(min, max).map((length) => wordOf(rng, length, alphabet));
}

/** `value` without a negative zero. */
const unsigned = (value: number): number => (Object.is(value, -0) ? 0 : value);

/** A whole number or a decimal's values within `min`/`max`: a typical one, then the edges. */
export function numberValues(settings: FieldSettings, rng: FuzzRng, isInteger: boolean): unknown[] {
  const lo = settings.min ?? -NUMBER_RANGE;
  const hi = settings.max ?? NUMBER_RANGE;
  const rounded = (value: number): number =>
    unsigned(isInteger ? Math.round(value) : Math.round(value * DECIMAL_PLACES) / DECIMAL_PLACES);
  const typical = rng.next() * (hi - lo) + lo;
  return [typical, lo, hi, 0, 1, -1, lo + 1, hi - 1, (lo + hi) / 2].map(rounded);
}
