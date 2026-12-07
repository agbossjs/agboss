/** The tree of a pattern of the safe regex subset (#885, decision 35), and what its reader and its writer share. */

/** The pattern uses what the subset does not cover; `reason` names the construct, never a value. */
export class UnsupportedPattern extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "UnsupportedPattern";
  }
}

export type Range = readonly [number, number];

export type Node =
  | { readonly type: "chars"; readonly ranges: readonly Range[]; readonly negated: boolean }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "seq"; readonly items: readonly Node[] }
  | { readonly type: "alt"; readonly options: readonly Node[] }
  | {
      readonly type: "repeat";
      readonly node: Node;
      readonly min: number;
      readonly max: number | undefined;
    };

export const DIGITS: Range = [48, 57];
export const UPPER: Range = [65, 90];
export const LOWER: Range = [97, 122];
export const WORD: readonly Range[] = [DIGITS, UPPER, LOWER, [95, 95]];
/** What `.` and the complement classes draw from: ASCII letters and digits. */
export const ALPHANUMERIC_POOL: readonly Range[] = [DIGITS, UPPER, LOWER];

export const unsupported = (what: string): never => {
  throw new UnsupportedPattern(what);
};

export const chars = (ranges: readonly Range[], negated = false): Node => ({
  type: "chars",
  ranges,
  negated,
});

/** Whether a repeat or anything under it can run without a bound. */
export function hasUnboundedRepeat(node: Node): boolean {
  switch (node.type) {
    case "repeat":
      return node.max === undefined || hasUnboundedRepeat(node.node);
    case "seq":
      return node.items.some(hasUnboundedRepeat);
    case "alt":
      return node.options.some(hasUnboundedRepeat);
    default:
      return false;
  }
}
