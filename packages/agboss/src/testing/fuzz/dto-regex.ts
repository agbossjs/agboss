import type { FuzzRng } from "./fuzz-rng.js";
import { patternOf, type CharRange, type PatternNode, type RepeatNode } from "./dto-regex-parse.js";

/**
 * Strings an anchored text pattern accepts (#1623): the tree of the pattern walked with a seeded
 * generator, its quantifiers taken at their smallest, their largest the length bound allows, or at
 * random — so a `{3,8}` is met at 3 and at 8 — and every string checked against the real
 * `RegExp` and the length bounds before it is kept. Bounded: a pattern no attempt satisfies
 * gives an empty list, and the caller names the DTO and the constraint.
 */

/** How a quantifier picks its count between its least and its most within the room. */
type Take = (min: number, top: number, rng: FuzzRng) => number;

/** The length bounds a string must keep. */
export interface LengthBounds {
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
}

/** How many repeats above its least an open quantifier gets when no `maxLength` bounds it. */
const OPEN_REPEATS = 8;
/** At the least, at the most, at random: the order the attempts take their quantifiers in. */
const TAKES: readonly Take[] = [
  (min) => min,
  (_, top) => top,
  (min, top, rng) => rng.int(min, top),
];
/** How many strings are written before the sampler gives up: 32 of each take. */
const ATTEMPTS: readonly Take[] = Array.from({ length: 32 }, () => TAKES).flat();

/** One code point of a range of `ranges`. */
function charOf(ranges: readonly CharRange[], rng: FuzzRng): string {
  const [lo, hi] = rng.pick(ranges);
  return String.fromCodePoint(rng.int(lo, hi));
}

/** The count a quantifier takes under `take`: its least, its most within `room`, or between. */
function countOf(node: RepeatNode, take: Take, rng: FuzzRng, room: number): number {
  return take(node.min, Math.min(node.max ?? node.min + room, node.min + room), rng);
}

/** Writes one string of `node`. */
function write(node: PatternNode, rng: FuzzRng, take: Take, room: number): string {
  switch (node.kind) {
    case "chars":
      return charOf(node.ranges, rng);
    case "seq":
      return node.items.map((item) => write(item, rng, take, room)).join("");
    case "alt":
      return write(rng.pick(node.options), rng, take, room);
    case "repeat": {
      const count = countOf(node, take, rng, room);
      return Array.from({ length: count }, () => write(node.node, rng, take, room)).join("");
    }
  }
}

/** Whether `text` keeps the bounds. */
const isWithin = (text: string, { minLength = 0, maxLength = Infinity }: LengthBounds): boolean =>
  text.length >= minLength && text.length <= maxLength;

/**
 * Up to `count` distinct strings `pattern` accepts within the bounds, in the order found: the
 * attempts take every quantifier at its least, at its most, then at random, in turn. An empty list:
 * no attempt found one. A pattern the generator cannot read is an `UnsupportedPatternError`.
 */
export function samplesOfPattern(
  pattern: RegExp,
  rng: FuzzRng,
  bounds: LengthBounds,
  count: number,
): readonly string[] {
  const tree = patternOf(pattern.source, /[uv]/.test(pattern.flags));
  // a `RegExp` with the global or sticky flag keeps a position between tests
  const fresh = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  const room = bounds.maxLength ?? OPEN_REPEATS;
  const found = new Set<string>();
  for (const take of ATTEMPTS) {
    if (found.size >= count) break;
    const text = write(tree, rng, take, room);
    if (isWithin(text, bounds) && fresh.test(text)) found.add(text);
  }
  return [...found];
}
