import { MiningBucket, type IntentChangeProposal, type MiningOptions } from "./mine-types.js";

/** What a cohort — one route of one workflow — has gathered. */
interface Cohort {
  readonly workflow: string;
  readonly routeSignature: string;
  readonly route: readonly string[];
  negativeFeedback: number;
  toolApprovalCorrections: number;
  firstMilliseconds: number;
  lastMilliseconds: number;
  readonly executionIds: string[];
}

/** One execution's contribution to a cohort. */
export interface CohortVote {
  readonly workflow: string;
  readonly routeSignature: string;
  readonly route: readonly string[];
  readonly executionId: string;
  readonly startedMilliseconds: number;
  readonly buckets: ReadonlySet<MiningBucket>;
}

const DEFAULT_MINIMUM_COUNT = 5;
const DEFAULT_MINIMUM_SPAN = 7 * 24 * 60 * 60 * 1000;
const EVIDENCE_IDS = 5;

/**
 * The cohorts that agree in direction (#1030, #1449): negative feedback and tool-approval
 * corrections on one route of one workflow, enough of them over a long enough time. An execution
 * whose judge disagrees with the people is left out until the judge is recalibrated — a drifting
 * judge is never mistaken for a drifting user. A proposal is a draft, and only a signature approves it.
 */
export class Cohorts {
  readonly #cohorts = new Map<string, Cohort>();

  /** Takes one execution's votes. */
  vote(vote: CohortVote): void {
    const { buckets } = vote;
    if (buckets.has(MiningBucket.JudgeHumanDisagreement)) return;
    const negative = buckets.has(MiningBucket.NegativeFeedback);
    const corrected = buckets.has(MiningBucket.ToolApprovalCorrection);
    if (!negative && !corrected) return;
    const key = `${vote.workflow}\u0000${vote.routeSignature}`;
    const cohort = this.#cohorts.get(key) ?? {
      workflow: vote.workflow,
      routeSignature: vote.routeSignature,
      route: vote.route,
      negativeFeedback: 0,
      toolApprovalCorrections: 0,
      firstMilliseconds: vote.startedMilliseconds,
      lastMilliseconds: vote.startedMilliseconds,
      executionIds: [],
    };
    if (negative) cohort.negativeFeedback += 1;
    if (corrected) cohort.toolApprovalCorrections += 1;
    cohort.firstMilliseconds = Math.min(cohort.firstMilliseconds, vote.startedMilliseconds);
    cohort.lastMilliseconds = Math.max(cohort.lastMilliseconds, vote.startedMilliseconds);
    if (cohort.executionIds.length < EVIDENCE_IDS) cohort.executionIds.push(vote.executionId);
    this.#cohorts.set(key, cohort);
  }

  /** The proposals of the cohorts that reach the thresholds, the largest first. */
  proposals(options: MiningOptions): readonly IntentChangeProposal[] {
    const minimumCount = options.cohortMinimumCount ?? DEFAULT_MINIMUM_COUNT;
    const minimumSpan = options.cohortMinimumSpanMilliseconds ?? DEFAULT_MINIMUM_SPAN;
    return [...this.#cohorts.values()]
      .filter(
        (cohort) =>
          cohort.negativeFeedback > 0 &&
          cohort.toolApprovalCorrections > 0 &&
          cohort.negativeFeedback + cohort.toolApprovalCorrections >= minimumCount &&
          cohort.lastMilliseconds - cohort.firstMilliseconds >= minimumSpan,
      )
      .sort(
        (left, right) =>
          right.negativeFeedback +
            right.toolApprovalCorrections -
            (left.negativeFeedback + left.toolApprovalCorrections) ||
          left.workflow.localeCompare(right.workflow) ||
          left.routeSignature.localeCompare(right.routeSignature),
      )
      .map((cohort) => ({
        status: "draft",
        workflow: cohort.workflow,
        routeSignature: cohort.routeSignature,
        route: cohort.route,
        evidence: {
          negativeFeedback: cohort.negativeFeedback,
          toolApprovalCorrections: cohort.toolApprovalCorrections,
          firstSeen: new Date(cohort.firstMilliseconds).toISOString(),
          lastSeen: new Date(cohort.lastMilliseconds).toISOString(),
          executionIds: cohort.executionIds,
        },
      }));
  }
}
