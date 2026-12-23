import type { ReflectionRollupRepository } from "../infrastructure/reflection-rollup.repository.js";
import { feedbackRollupOf, type FeedbackFacts } from "./feedback-delta.js";
import { runRollupOf } from "./run-delta.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";

/** Where the recorder's warnings go. */
export interface ReflectionLog {
  warn(code: string, text: string, fields: Readonly<Record<string, unknown>>): void;
}

/**
 * Writes what a run ended with, and what a person said of it, into the rollup store (#1664). It is `$0` — no model call — and it
 * never fails what it records: a refused run (a name no store may key by) and a failed write are warnings that name the
 * execution and never the error's text (a connection string is not a log line).
 */
export class ReflectionRecorder {
  constructor(
    private readonly store: ReflectionRollupRepository,
    private readonly settings: ReflectionSettings,
    private readonly log: ReflectionLog,
  ) {}

  /** A run that ended or rests at a pause. */
  async recordEnded(facts: EndedRunFacts): Promise<void> {
    const made = runRollupOf(facts, this.settings);
    if ("refused" in made) return this.#refused(facts, made.refused);
    await this.#write(facts, () => this.store.recordRunDelta(made.delta, made.anomaly));
  }

  /** A feedback on a kept run. */
  async recordFeedback(run: EndedRunFacts, feedback: FeedbackFacts): Promise<void> {
    const made = feedbackRollupOf(run, feedback, this.settings);
    if ("refused" in made) return this.#refused(run, made.refused);
    await this.#write(run, () => this.store.recordFeedbackDelta(made.delta, made.anomaly));
  }

  #refused(facts: EndedRunFacts, why: string): void {
    this.log.warn(
      "reflection.refused",
      `the rollup of execution ${facts.executionId} was refused: ${why}`,
      {
        executionId: facts.executionId,
        tenantId: facts.tenantId,
      },
    );
  }

  async #write(facts: EndedRunFacts, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch {
      this.log.warn(
        "reflection.failed",
        `the rollup of execution ${facts.executionId} could not be written`,
        {
          executionId: facts.executionId,
          tenantId: facts.tenantId,
        },
      );
    }
  }
}
