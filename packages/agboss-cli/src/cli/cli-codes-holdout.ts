import type { CliCode } from "./cli-codes.js";

/** The failures of the holdout in custody (#1468, decision 127): the gap that exits 5 (the refusal that exits 8 is registered with the gate's eval stage). */
export const HOLDOUT_CODES: readonly CliCode[] = [
  {
    code: "eval.holdout-gap",
    kind: "quality",
    means:
      "the visible set passes more than the hidden one by over holdoutMaxGap: the cases were fitted to",
    fix: "the report names only the gap and the threshold; look at what the visible cases were tuned to",
  },
];
