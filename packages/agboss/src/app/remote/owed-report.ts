import { errorRecordOf } from "../../core/error-record.js";
import type { ChildrenSettling } from "../../flow/runtime/remote/children-settling.js";
import type { QueuedChildExecution } from "../../infrastructure/child-execution-queue.repository.js";
import type { OwedEffect } from "../../infrastructure/execution-history.repository.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import { outsideLease } from "../lease-scope.js";
import type { SettlingParts } from "./children-ahead.js";
import { effectsNowOf } from "./child-losses.js";

/** How often the running steps of the children are read again while the same ones run. */
const REREAD_EVERY: Milliseconds = seconds(10);

/** The undoable actions the children run now. */
async function owedBy(
  parts: SettlingParts,
  rows: readonly QueuedChildExecution[],
): Promise<readonly OwedEffect[]> {
  const found: OwedEffect[] = [];
  for (const row of rows)
    for (const { name, executionId = row.executionId } of await effectsNowOf(parts, row))
      found.push({ name, executionId });
  return found;
}

/**
 * What a wait for children (#1850) still owes, on the root's history record (`owedEffects`): for people to look at. Nothing is
 * decided by it, so it never holds up the wait: the writes go on beside it, one after the other, and the first that fails is a
 * warning. Nothing is written where the application keeps no history, or where no lease is held to write under.
 */
export class OwedReport {
  #writes: Promise<void> = Promise.resolve();
  #isWriting = false;
  #seen: { readonly rows: string; readonly at: number } | undefined;
  #written: string | undefined;
  #isTold = false;

  constructor(
    private readonly parts: SettlingParts,
    private readonly call: ChildrenSettling,
  ) {}

  /** The children that still run: what they have under way is written when it changed. */
  running(rows: readonly QueuedChildExecution[]): void {
    const names = rows.map((row) => row.executionId).join();
    const at = this.parts.clock.now().getTime();
    const isKnown = this.#seen?.rows === names && at - this.#seen.at < REREAD_EVERY;
    if (this.#isWriting || isKnown) return;
    this.#seen = { rows: names, at };
    this.#write(() => owedBy(this.parts, rows));
  }

  /** The wait is over: it owes nothing any more, nor does what an earlier holder had written of it. */
  settled(): void {
    this.#write(() => Promise.resolve([]));
  }

  #write(effectsOf: () => Promise<readonly OwedEffect[]>): void {
    this.#isWriting = true;
    this.#writes = this.#writes
      // a store that does not answer ends no lease: the wait goes on under it
      .then(() => outsideLease(() => this.#reported(effectsOf)))
      .catch((error: unknown) => {
        this.#told(error);
      })
      .finally(() => {
        this.#isWriting = false;
      });
  }

  async #reported(effectsOf: () => Promise<readonly OwedEffect[]>): Promise<void> {
    const { history } = this.parts;
    const { lease, signal, tree, childExecutionId } = this.call;
    if (history === undefined || lease === undefined) return;
    const effects = await effectsOf();
    const text = JSON.stringify(effects);
    const { leaseExecutionId, token } = lease;
    // read right before the write: a holder that lost its lease reports nothing, nor does one that yielded it
    if (text === this.#written || token === undefined || signal.aborted) return;
    const { tenantId, rootExecutionId } = tree;
    const waitsFor = childExecutionId ?? rootExecutionId;
    const report = { leaseExecutionId, token, waitsFor, effects };
    await history.recordOwedEffects(tenantId, rootExecutionId, report);
    this.#written = text;
  }

  /** Once a wait: a store that is away is so at the next look too. */
  #told(error: unknown): void {
    if (this.#isTold) return;
    this.#isTold = true;
    const { tenantId, rootExecutionId } = this.call.tree;
    this.parts.log.warn(
      "execution-history.failed",
      `what the undo of execution ${rootExecutionId} waits for could not be written to its record (${errorRecordOf(error).code}): the undo goes on`,
      { executionId: rootExecutionId, tenantId },
    );
  }
}
