import type { ExperimentReweight } from "../experiments/create-schema.js";
import type { ExperimentQuery, ExperimentRecord } from "../experiments/record.js";
import type { NotComparedShadows } from "../experiments/rollup-hours.js";
import type { CreateExperimentInput } from "../experiments/types.js";
import type { QueuedOfVariant } from "../infrastructure/root-queue-results.js";

/** What `app.experiments` takes and gives (#1665, ADR-0048). */

/** `app.experiments.create`: the experiment, and what whoever creates it should know (none of it refuses it). */
export interface CreatedExperiment {
  readonly experiment: ExperimentRecord;
  readonly warnings: readonly string[];
}

/** `app.experiments.status`: the experiment, whether it ran past its `maxDuration` and is monitored, and the roots and shadows that wait for its variants. */
export interface ExperimentStatusReport {
  readonly experiment: ExperimentRecord;
  readonly isStale: boolean;
  /** Whether an instance looks at the experiments: while none does, no cap and no guardrail acts. */
  readonly isMonitored: boolean;
  readonly queued: readonly QueuedOfVariant[];
  /**
   * The shadows that say nothing of their variant and are in none of its runs, by reason: no guardrail and no promotion reads them.
   * Absent when nobody counts them: outside a shadow mirror, and in an application that records no reflection rollups.
   */
  readonly notCompared?: readonly NotComparedShadows[] | undefined;
}

/** What a gate in a delivery pipeline does with a variant: `hold` while neither is decided. */
export type ExperimentGateVerdict = "promote" | "rollback" | "hold";

/** The online experiments of an application, for an operator or a pipeline. An experiment is of a workflow, not of one tenant: no call names one. */
export interface ExperimentCommands {
  /** Creates an experiment that takes roots at once. An input with an unknown field, or a number out of its range, is `experiment.invalid`: a misspelt guardrail guards nothing. While no instance runs the monitor, a guardrail, a split's spend cap and a promotion by itself are `experiment.not-monitored`. */
  create(input: CreateExperimentInput): Promise<CreatedExperiment>;
  list(query: ExperimentQuery): Promise<readonly ExperimentRecord[]>;
  status(experimentId: string): Promise<ExperimentStatusReport>;
  /** New weights for open variants and new variants; slots move only to and from control. */
  reweight(experimentId: string, change: ExperimentReweight): Promise<ExperimentRecord>;
  /** The variant to the next of its `stepsBps`; with `fromBps`, only while it still has that weight. */
  step(experimentId: string, variantId: string, fromBps?: number): Promise<ExperimentRecord>;
  /** Ends the search for a winner: the variant has the whole traffic until `close`. Of a shadow mirror only the decision is recorded. */
  promote(experimentId: string, variantId: string): Promise<ExperimentRecord>;
  /** Aborts every variant something is sent to: the open ones, and a winner that serves. */
  abort(experimentId: string): Promise<ExperimentRecord>;
  /** Ends a promoted experiment, once its winner is the default in code. */
  close(experimentId: string): Promise<ExperimentRecord>;
  /** Aborts one variant as the operator: its siblings run on. */
  abortVariant(experimentId: string, variantId: string): Promise<ExperimentRecord>;
  /** What the experiment has decided of the variant: `promote` once it is marked ready or promoted, `rollback` once it was aborted. */
  gate(experimentId: string, variantId: string): Promise<ExperimentGateVerdict>;
}

/** The part of `App` that is the online experiments. */
export interface ExperimentsOfApp {
  /** The online experiments (#1665, ADR-0048): canaries, A/B splits and shadow runs, created, moved and ended. */
  readonly experiments: ExperimentCommands;
}
