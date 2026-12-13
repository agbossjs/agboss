import {
  ShadowDivergenceKind,
  ShadowEnd,
  type ShadowBoundaryMiss,
  type ShadowSide,
} from "./shadow-kinds.js";

/**
 * How a replay compares with the kept execution (#1477), in a fixed order — the first that holds wins: a boundary left
 * the frozen world; it paused where production was not resting; it failed; it finished where production failed; it
 * finished without opening a pause production was answered at; its finish or route changed; else it matched.
 */

/** What the replay found besides the two sides. */
export interface ShadowFindings {
  /** The first boundary it left its world at. */
  readonly miss?: ShadowBoundaryMiss | undefined;
  /** The target of the pause it rests at, unanswered. */
  readonly restingAt?: string | undefined;
  /** The target of a kept answer no pause of the candidate took. */
  readonly untaken?: string | undefined;
}

/** The kind, and the pause target that tells it. */
export interface ShadowVerdict {
  readonly kind: ShadowDivergenceKind;
  readonly pauseTarget?: string;
}

const sameRoute = (kept: ShadowSide, candidate: ShadowSide): boolean =>
  kept.end === candidate.end &&
  kept.finish === candidate.finish &&
  kept.routeSignature === candidate.routeSignature;

/** A replay that did not end on its own: it failed, or something stopped or cancelled it. */
const NOT_ENDED = new Set<ShadowEnd>([ShadowEnd.Failed, ShadowEnd.Stopped, ShadowEnd.Cancelled]);

function endedVerdict(kept: ShadowSide, candidate: ShadowSide, untaken?: string): ShadowVerdict {
  if (NOT_ENDED.has(candidate.end))
    return {
      kind:
        kept.end === ShadowEnd.Failed && kept.errorCode === candidate.errorCode
          ? ShadowDivergenceKind.Matched
          : ShadowDivergenceKind.NewError,
    };
  if (kept.end === ShadowEnd.Failed) return { kind: ShadowDivergenceKind.ResolvedError };
  // a kept answer no pause took tells a missing pause only of a candidate that finished
  if (untaken !== undefined && candidate.end === ShadowEnd.Finished)
    return { kind: ShadowDivergenceKind.MissingPause, pauseTarget: untaken };
  return {
    kind: sameRoute(kept, candidate)
      ? ShadowDivergenceKind.Matched
      : ShadowDivergenceKind.RouteChanged,
  };
}

export function classifyShadow(
  kept: ShadowSide,
  candidate: ShadowSide,
  findings: ShadowFindings,
): ShadowVerdict {
  if (findings.miss !== undefined) return { kind: ShadowDivergenceKind.DivergedBoundary };
  const { restingAt } = findings;
  if (restingAt !== undefined && kept.end !== ShadowEnd.Paused)
    return { kind: ShadowDivergenceKind.NewPause, pauseTarget: restingAt };
  return endedVerdict(kept, candidate, findings.untaken);
}
