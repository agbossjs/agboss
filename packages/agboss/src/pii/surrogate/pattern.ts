import { Reader } from "./pattern-reader.js";
import {
  ALPHANUMERIC_POOL,
  unsupported,
  UnsupportedPattern,
  type Node,
  type Range,
} from "./pattern-tree.js";
import type { SurrogateStream } from "./stream.js";

/**
 * A string that matches a `@Text({ pattern })` (#885, decision 35), made from the bounded regex
 * subset `pattern-reader.ts` reads. Whatever is made is also tested against the pattern and the
 * field's length limits: a pattern outside the subset throws `UnsupportedPattern`, one no attempt
 * could satisfy gives `undefined` — the caller fails closed, never a value that might not be valid.
 */
export { UnsupportedPattern };

const MAX_SOURCE = 256;
const ALLOWED_FLAGS = new Set(["g", "i", "y"]);
const ATTEMPTS = 16;
/** The longest shortest value a pattern may have, and the most nodes one value may be made of. */
const MAX_SHORTEST = 4096;
const MAX_STEPS = 20_000;
const saturated = (length: number): number => Math.min(MAX_SHORTEST + 1, length);

/** How far past its shortest value a pattern may be asked to go on attempt `attempt`. */
const reachOf = (attempt: number): number => 3 + attempt * 4;

/** The length of the shortest value of a node. */
function shortestOf(node: Node): number {
  switch (node.type) {
    case "text":
      return node.text.length;
    case "chars":
      return 1;
    case "seq":
      return node.items.reduce((sum, item) => saturated(sum + shortestOf(item)), 0);
    case "alt":
      return Math.min(...node.options.map(shortestOf));
    case "repeat":
      return saturated(node.min * shortestOf(node.node));
  }
}

/** The characters a value may still grow by: the flexible repeats spend it, mostly all of it. */
interface Budget {
  left: number;
  /** The nodes that may still be made: nested minimums cannot multiply without end. */
  steps: number;
}

const isSurrogateHalf = (point: number): boolean => point >= 0xd800 && point <= 0xdfff;

function pickChar(ranges: readonly Range[], negated: boolean, stream: SurrogateStream): string {
  const pool = negated ? ALPHANUMERIC_POOL : ranges;
  const isAllowed = (point: number): boolean =>
    !isSurrogateHalf(point) &&
    (!negated || !ranges.some(([low, high]) => point >= low && point <= high));
  for (let tries = 0; tries < 64; tries += 1) {
    const [low, high] = stream.pick(pool);
    const point = stream.between(low, high);
    if (isAllowed(point)) return String.fromCodePoint(point);
  }
  return unsupported("a class with no character to draw");
}

/** The repetitions of a repeat: its minimum, then as many more as the budget and the bound allow. */
function repeated(
  node: Extract<Node, { type: "repeat" }>,
  stream: SurrogateStream,
  budget: Budget,
): string {
  const parts = Array.from({ length: node.min }, () => {
    const part = made(node.node, stream, budget);
    // the budget is what a value may grow by past its shortest, which already counts the minimum
    budget.left -= part.length - shortestOf(node.node);
    return part;
  });
  // most repeats spend all they may, some stop early: the lengths of a value vary
  const spendsAll = stream.below(4) !== 0;
  while (
    (node.max === undefined || parts.length < node.max) &&
    budget.left > 0 &&
    (spendsAll || stream.below(2) === 0)
  ) {
    const part = made(node.node, stream, budget);
    budget.left -= part.length;
    parts.push(part);
  }
  return parts.join("");
}

function made(node: Node, stream: SurrogateStream, budget: Budget): string {
  budget.steps -= 1;
  if (budget.steps < 0) unsupported("a pattern that takes too many steps to make");
  switch (node.type) {
    case "text":
      return node.text;
    case "chars":
      return pickChar(node.ranges, node.negated, stream);
    case "seq":
      return node.items.map((item) => made(item, stream, budget)).join("");
    case "alt":
      return made(stream.pick(node.options), stream, budget);
    case "repeat":
      return repeated(node, stream, budget);
  }
}

/** The field's length limits. */
export interface PatternLimits {
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
}

/** The tree of a pattern, once its source and flags are known to be in the subset. */
function treeOf(pattern: RegExp): Node {
  if (pattern.source.length > MAX_SOURCE) unsupported("a pattern longer than 256 characters");
  for (const flag of pattern.flags) if (!ALLOWED_FLAGS.has(flag)) unsupported(`the flag ${flag}`);
  return new Reader(pattern.source).parse();
}

/**
 * A value of `pattern` within `limits`, from `stream`; `undefined` when no attempt fits the limits.
 * Throws `UnsupportedPattern` for a pattern outside the subset.
 */
export function patternValueOf(
  pattern: RegExp,
  limits: PatternLimits,
  stream: SurrogateStream,
): string | undefined {
  const tree = treeOf(pattern);
  const test = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  const shortest = shortestOf(tree);
  if (shortest > Math.min(MAX_SHORTEST, limits.maxLength ?? MAX_SHORTEST))
    unsupported("a pattern whose shortest value is too long");
  const minLength = limits.minLength ?? 0;
  const maxLength = limits.maxLength ?? Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const own = stream.attempt(attempt);
    const low = Math.max(shortest, minLength);
    const target = own.between(low, Math.max(low, Math.min(maxLength, low + reachOf(attempt))));
    const value = made(tree, own, { left: target - shortest, steps: MAX_STEPS });
    if (value.length >= minLength && value.length <= maxLength && test.test(value)) return value;
  }
  return undefined;
}
