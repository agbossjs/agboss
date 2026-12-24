import { definedOf, type Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { PauseScanAfter } from "../infrastructure/pause-notices.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { WakeRefusalKind, WakeRefusalReason } from "../infrastructure/wake-refusals.js";
import type { LeavePause } from "./pause-refusals.js";
import type { TimerLook } from "./pause-timers.js";

/**
 * The poll look of the pause timers (#1492, decision 72): every tick, the pending pauses whose channel's poll is due
 * (`findDuePolls`: sent, `nextPollAt` passed, unclaimed, not past their deadline — that is the expiry's —, every
 * tenant, the earliest first, pages of `POLL_PAGE`) of the trees of this instance's workflows are polled by the
 * workflow of their tree: it claims the poll with an atomic compare-and-set (of any number of instances one does),
 * calls the channel's `poll` and writes its outcome under the claim's token (`app/pause-poll.ts`). No lease, no tree
 * move beyond the answer a poll finds. A tree whose root has no record of this instance's workflows is another
 * application's on a shared store: left alone.
 *
 * As the reminder look (#1070, #1071, #1072, #1092): a look is one sweep with a keyset cursor, so a pause nobody here
 * can poll (another application's, a held tree, a build that cannot continue it) stays due and is passed — never read
 * again within the sweep — and cannot hide the polls behind it; each poll is started, not awaited, so a slow external
 * API never stalls the timer loop or another look, with at most `POLL_IN_FLIGHT` in flight (a sweep cut short by that
 * goes on from where it stopped); a pause already being polled here is not started again.
 */

/** How many due polls one page of a look reads. */
export const POLL_PAGE = 50;

/** The most polls in flight at once on one instance: a channel's slow system holds a place, never the loop. */
export const POLL_IN_FLIGHT = 20;

/** One workflow's poll of a pause of its trees; `onClaimed` is called once the poll is claimed. Why it was left, when it was (#786). */
export type PollPause = (
  pause: PauseRecord,
  signal: AbortSignal,
  onClaimed: () => void,
) => Promise<WakeRefusalReason | undefined>;

/** What the look reads and does. */
export interface PollSources {
  readonly pauses: Pick<PausedExecutionRepository, "findDuePolls">;
  /** The roots' records: the workflow a tree belongs to. */
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  /** Each workflow's poll, by the bundle its records name. */
  readonly polls: ReadonlyMap<string, PollPause>;
  readonly clock: Clock;
  readonly log: FrameworkLog;
  /** Aborted by the instance's stop: the look ends between two pauses, a poll in flight gives its claim back. */
  readonly signal: AbortSignal;
  /** Keeps that a due poll was left (#786). */
  readonly leave?: LeavePause | undefined;
}

/** The keyset that continues after `pause` in the poll scan's order. */
const afterOf = (pause: PauseRecord): PauseScanAfter => ({
  at: definedOf(pause.nextPollAt, "a pause the poll scan found has a poll due"),
  tenantId: pause.tenantId,
  pauseId: pause.pauseId,
});

/** One instance's poll look: the polls it started, and where a cut-short sweep goes on. */
export class PollLook {
  readonly #inFlight = new Map<string, Promise<void>>();
  /** Where a sweep cut short by the cap went on from: the next one continues after it. */
  #resumeAfter: PauseScanAfter | undefined;

  constructor(private readonly sources: PollSources) {}

  /** Resolves once the polls in flight ended (the instance's stop awaits them). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#inFlight.values()]);
  }

  /** One look: the due polls page by page from the cursor, each started once. */
  async run(): Promise<void> {
    const { pauses, clock, signal } = this.sources;
    const now = clock.now();
    let after = this.#resumeAfter;
    this.#resumeAfter = undefined;
    for (;;) {
      const page = await pauses.findDuePolls(now, POLL_PAGE, after);
      for (const pause of page) {
        if (signal.aborted) return;
        const key = `${pause.tenantId}\0${pause.pauseId}`;
        if (!this.#inFlight.has(key)) {
          if (this.#inFlight.size >= POLL_IN_FLIGHT) {
            this.#resumeAfter = after;
            return;
          }
          // until it claims or ends: a pause nobody here can poll ends in a few reads and takes no
          // place of the cap, so it cannot hold the polls behind it back (#1092)
          await this.#start(key, pause);
        }
        after = afterOf(pause);
      }
      // the last page: the sweep is over, the next look starts from the earliest again
      if (page.length < POLL_PAGE) return;
    }
  }

  /** Starts the poll of `pause`; its failure is told, never thrown. Resolves once it claimed the poll or ended without. */
  #start(key: string, pause: PauseRecord): Promise<void> {
    let decide: () => void = () => undefined;
    const decided = new Promise<void>((resolve) => {
      decide = resolve;
    });
    const poll = this.#poll(pause, () => {
      decide();
    })
      .catch(async (error: unknown) => {
        // a stop cut it: the pause stays due for the next instance's look
        if (this.sources.signal.aborted) return;
        const text = `the poll of a pause of execution ${pause.rootExecutionId} failed: ${String(error)}`;
        this.sources.log.warn("pause.poll-failed", text, {
          tenantId: pause.tenantId,
          executionId: pause.rootExecutionId,
        });
        await this.sources.leave?.(pause, WakeRefusalKind.Poll, WakeRefusalReason.Failed);
      })
      .finally(() => {
        this.#inFlight.delete(key);
        decide();
      });
    this.#inFlight.set(key, poll);
    return decided;
  }

  async #poll(pause: PauseRecord, onClaimed: () => void): Promise<void> {
    const { records, polls, signal } = this.sources;
    // a root with no record (another application's tree on a shared store) is skipped
    const record = await records.findByTenantIdAndRunId(pause.tenantId, pause.rootExecutionId);
    if (record === undefined) return;
    const left = await polls.get(record.workflow)?.(pause, signal, onClaimed);
    if (left !== undefined) await this.sources.leave?.(pause, WakeRefusalKind.Poll, left);
  }
}

/** One workflow of the instance, as the poll look needs it: its name and its poll of a pause. */
export interface PollingWorkflow {
  readonly deps: { readonly config: { readonly name: string } };
  readonly poll: PollPause;
}

/** The poll look as a look of the pause timers (`pause-timers.ts`): its name, and one look. */
export const pollLookOf = (
  infrastructure: Pick<Infrastructure, "pausedExecutions" | "records" | "clock">,
  log: FrameworkLog,
  workflows: readonly PollingWorkflow[],
  signal: AbortSignal,
  leave?: LeavePause,
): TimerLook => {
  const look = new PollLook({
    pauses: infrastructure.pausedExecutions,
    records: infrastructure.records,
    polls: new Map(workflows.map((one) => [one.deps.config.name, one.poll])),
    clock: infrastructure.clock,
    log,
    signal,
    leave,
  });
  return { name: "polls", run: () => look.run(), settled: () => look.settled() };
};
