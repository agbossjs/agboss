import { causeOptionOf } from "../../core/errors.js";
import { ShadowBoundary, type ShadowBoundaryMiss } from "./shadow-kinds.js";

/** The codes a replay's leak is stopped with (#1477). */
export type ShadowBoundaryCode =
  "eval.cassette-miss" | "eval.network-blocked" | "eval.boundary-unstubbed";

/**
 * A replay left its frozen world (#1477): a boundary call the kept execution never made, or a request that is
 * not a `@ModelProvider`'s. Thrown where the call was about to leave the process — nothing left it — and
 * carrying only the boundary and the component's name, never an argument.
 */
export class ShadowBoundaryError extends Error {
  override readonly name = "ShadowBoundaryError";
  readonly code: ShadowBoundaryCode;

  readonly miss: ShadowBoundaryMiss;

  /** `code` and `why`: an eval attempt's own (#884); default: the replay's. */
  constructor(options: {
    readonly miss: ShadowBoundaryMiss;
    readonly code?: ShadowBoundaryCode;
    readonly why?: string;
    readonly cause?: unknown;
  }) {
    const { miss, why = "is outside the replay's frozen world" } = options;
    const code =
      options.code ??
      (miss.boundary === ShadowBoundary.Network ? "eval.network-blocked" : "eval.cassette-miss");
    super(`${code}: ${miss.boundary} ${miss.name} ${why}`, causeOptionOf(options.cause));
    this.miss = miss;
    this.code = code;
  }
}
