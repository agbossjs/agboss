import type { AssembledPii } from "./assembly.js";

/** A workflow that lists no policy anywhere: every set empty. */
export const NO_PII = {
  byElement: new Map(),
  observability: [],
  model: [],
  excludes: { workflow: [], byElement: new Map() },
  chains: [],
  classes: [],
  detectors: [],
} satisfies AssembledPii;
