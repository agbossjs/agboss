import type { FuzzRng } from "./fuzz-rng.js";
import { patternOf, type CharRange, type PatternNode } from "./dto-regex-parse.js";

export { UnsupportedPatternError } from "./dto-regex-parse.js";

/**
 * Strings an anchored text pattern accepts (#1623): the tree of the pattern walked with a seeded
 * generator, its quantifiers taken at their smallest, their largest the length bound allows, or at
 * random — so a `{3,8}` is met at 3 and at 8 — and every string checked against the real
 * `RegExp` and the length bounds before it is kept. Bounded: a pattern no attempt satisfies
 * gives an empty list, and the caller names the DTO and the constraint.
 */

/** How a quantifier picks its count. */
type Take = "min" | "max" | "random";

/** The length bounds a string must keep. */
export interface LengthBounds {
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
}

/** How many extra repeats an unbounded quantifier gets when nothing else bounds it. */
const OPEN_REPEATS = 3;
const ATTEMPTS = 96;

/** One code point of `ranges`, each range weighted by its size. */
function charOf(ranges: readonly CharRange[], rng: FuzzRng): string {
  const sizes = ranges.map(([lo, hi]) => hi - lo + 1);
  let left = rng.int(0, sizes.reduce((sum, size) => sum + size, 0) - 1);
  for (const [index, size] of sizes.entries()) {
    if (left < size) {
      const code = (ranges[index]?.[0] ?? 0) + left;
      // half of a surrogate pair is no character
      return String.fromCodePoint(code >= 0xd800 && code <= 0xdfff ? 0x20 : code);
    }
    left -= size;
  }
  return "";
}

/** The count a quantifier takes under `take`. */
function countOf(
  min: number,
  max: number | undefined,
  take: Take,
  rng: FuzzRng,
  room: number,
): number {
  const top = Math.max(min, Math.min(max ?? min + room, min + room));
  if (take === "min") return min;
  if (take === "max") return top;
  return rng.int(min, top);
}

/** Writes one string of `node`. */
function write(node: PatternNode, rng: FuzzRng, take: Take, room: number): string {
  switch (node.kind) {
    case "chars":
      return charOf(node.ranges, rng);
    case "seq":
      return node.items.map((item) => write(item, rng, take, room)).join("");
    case "alt":
      return write(
        take === "min" ? (node.options[0] ?? node) : rng.pick(node.options),
        rng,
        take,
        room,
      );
    case "repeat": {
      const count = countOf(node.min, node.max, take, rng, room);
      return Array.from({ length: count }, () => write(node.node, rng, take, room)).join("");
    }
  }
}

/** Whether `text` keeps the bounds. */
const isWithin = (text: string, { minLength, maxLength }: LengthBounds): boolean =>
  text.length >= (minLength ?? 0) && text.length <= (maxLength ?? Number.POSITIVE_INFINITY);

/**
 * Up to `count` distinct strings `pattern` accepts within the bounds, the smallest and the
 * largest first. An empty list: no attempt found one. A pattern the generator cannot read is an
 * `UnsupportedPatternError`.
 */
export function samplesOfPattern(
  pattern: RegExp,
  rng: FuzzRng,
  bounds: LengthBounds,
  count: number,
): readonly string[] {
  const tree = patternOf(pattern.source);
  const found = new Set<string>();
  const roomOf = (attempt: number): number =>
    attempt % 3 === 0 ? OPEN_REPEATS : Math.max(OPEN_REPEATS, bounds.maxLength ?? OPEN_REPEATS * 4);
  const takes: readonly Take[] = ["min", "max", "random"];
  for (let attempt = 0; attempt < ATTEMPTS && found.size < count; attempt += 1) {
    const take = takes[attempt % 3] ?? "random";
    const text = write(tree, rng, take, roomOf(attempt));
    // a `RegExp` with the global or sticky flag keeps a position between tests
    const fresh = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    if (isWithin(text, bounds) && fresh.test(text)) found.add(text);
  }
  return [...found];
}
