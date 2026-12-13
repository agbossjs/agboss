import {
  computeStartExpectations,
  DEFAULT_EXPECTATION_MAX_SAMPLES,
  type ExpectationQuery,
  type ExpectationSample,
  type StartExpectationStats,
} from "../describe/expected-bounds.js";
import type { TreeIdentity } from "../app/tree-summary.js";
import type { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { ExecutionTreeSummary } from "../infrastructure/execution-history-types.js";
import type { Clock } from "../infrastructure/clock.js";
import type { SoftLimitOptions } from "./soft-limits.js";

/**
 * The rolling window of ended root executions an instance keeps in memory (#1550): the latest 1,000 per
 * `(workflow, start)`, whatever the application's history retention — so `app.executionExpectations()`,
 * the readiness summary and the soft limits work with no history store. Numbers only (a sample holds a
 * summary, a status and two ids of the tenant's, never a payload), a ring that drops its oldest.
 */
export class ExpectationReservoir {
  readonly #rings = new Map<string, ExpectationSample[]>();

  constructor(readonly capacity: number = DEFAULT_EXPECTATION_MAX_SAMPLES) {}

  /** Adds one ended execution's sample, dropping the oldest of its start beyond `capacity`. */
  add(sample: ExpectationSample): void {
    const key = `${sample.workflow}\u0000${sample.start}`;
    const ring = this.#rings.get(key) ?? [];
    ring.push(sample);
    if (ring.length > this.capacity) ring.shift();
    this.#rings.set(key, ring);
  }

  /** Every sample, oldest first within a start. */
  all(): readonly ExpectationSample[] {
    return [...this.#rings.values()].flat();
  }

  /** The samples of one start. */
  of(workflow: string, start: string): readonly ExpectationSample[] {
    return this.#rings.get(`${workflow}\u0000${start}`) ?? [];
  }

  get isEmpty(): boolean {
    return this.#rings.size === 0;
  }
}

/** What an instance's recorder is made of. */
export interface ExpectationRecorderParts {
  readonly clock: Clock;
  /** Which build, assembly and profiles the instance runs: read at each end, the build registers after the deps are made. */
  readonly identity: () => TreeIdentity;
  /** The soft limits of a workflow by its name: its own over the application's default. */
  readonly softLimitsOf: (workflow: string) => SoftLimitOptions | undefined;
  /** Where each ended execution's figures go: the instance's histograms. */
  readonly onEnded?: ((ended: EndedFigures) => void) | undefined;
  /** Where each soft-limit breach is counted: its workflow, start and dimension. */
  readonly onSoftLimit?:
    | ((breach: { workflow: string; start: string; dimension: string }) => void)
    | undefined;
}

/** The figures of one ended root execution, for the histograms: labels are bounded, never a tenant or an id. */
export interface EndedFigures {
  readonly workflow: string;
  readonly start: string;
  readonly status: ExecutionHistoryStatus;
  readonly summary: ExecutionTreeSummary;
}

/**
 * The instance's expectations (#1550): the reservoir of its ended executions, the identity its
 * summaries are stamped with, and the soft limits of each workflow.
 */
export class ExpectationRecorder {
  readonly reservoir = new ExpectationReservoir();

  constructor(readonly parts: ExpectationRecorderParts) {}

  /** The identity the summaries of this instance carry. */
  identity(): TreeIdentity {
    return this.parts.identity();
  }

  softLimitsOf(workflow: string): SoftLimitOptions | undefined {
    return this.parts.softLimitsOf(workflow);
  }

  /** Adds an ended execution to the window and the histograms. */
  record(sample: ExpectationSample): void {
    this.reservoir.add(sample);
    this.parts.onEnded?.({
      workflow: sample.workflow,
      start: sample.start,
      status: sample.status,
      summary: sample.summary,
    });
  }

  /** The expected figures the window holds, per start (the instance's own build by default). */
  expectations(query: ExpectationQuery = {}): readonly StartExpectationStats[] {
    return computeStartExpectations(this.reservoir.all(), query, {
      source: "execution-history",
      nowMs: this.parts.clock.now().getTime(),
      snapshotHash: this.identity().snapshotHash,
    });
  }
}
