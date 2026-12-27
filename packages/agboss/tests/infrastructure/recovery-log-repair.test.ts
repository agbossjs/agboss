/**
 * #939 AC5 (#910 I11): the audit log has an entry for every closed pause even if the process died
 * between the close and its log write — the retention writes a missing entry before it removes the
 * record; one already there is left as it is; a backlog over one listing is still logged and removed.
 */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import {
  NO_RECIPIENTS,
  PauseResolution,
  PauseStatus,
  type PauseAnswer,
} from "../../src/infrastructure/pause-record.js";
import { removeClosedPauses, REPAIR_PAGE } from "../../src/infrastructure/pause-log-repair.js";
import { removeExpired } from "../../src/infrastructure/retention-sweep.js";
import { APPROVED_BY_MANAGER, pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { logPauseAnswer, logPauseNotTaken } from "../../src/infrastructure/pause-answer-log.js";
import { hours } from "../../src/units/index.js";

const CLOSED = new Date("2026-01-05T09:00:00.000Z");

/** Execution records whose next `count` log writes (answers and not-taken marks) are lost. */
class ForgetfulRecords extends InMemoryExecutionRecordRepository {
  lost = 0;

  override savePauseAnswer(
    ...args: Parameters<InMemoryExecutionRecordRepository["savePauseAnswer"]>
  ) {
    if (this.lost > 0) {
      this.lost -= 1;
      return Promise.resolve();
    }
    return super.savePauseAnswer(...args);
  }

  override markPauseAnswerNotTaken(
    ...args: Parameters<InMemoryExecutionRecordRepository["markPauseAnswerNotTaken"]>
  ) {
    if (this.lost > 0) {
      this.lost -= 1;
      return Promise.resolve();
    }
    return super.markPauseAnswerNotTaken(...args);
  }
}

function setUp() {
  const clock = new VirtualClock(new Date(CLOSED.getTime() + hours(48)));
  const pauses = new InMemoryPausedExecutionRepository();
  const answers = new ForgetfulRecords(clock, new RandomIdGenerator());
  const sources = { clock, pauses, answers, pauseRecordRetention: hours(24) };
  const sweep = () =>
    removeExpired(sources, (text) => {
      throw new Error(text);
    });
  const logOf = () => answers.findPauseAnswersByTenantIdAndRootExecutionId("default", "run-1");
  return { pauses, answers, sweep, logOf };
}

describe("#939 AC5: the retention writes a lost log entry before it removes the record", () => {
  it("a close whose log write was lost (the store drops savePauseAnswer once): written, then the record removed", async () => {
    const { pauses, answers, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-1", "run-1:clerk-agent:1:call-1"));
    const closed = await pauses.cancelByTenantIdAndPauseId(
      "default",
      "p-1",
      PauseResolution.Withdrawn,
      CLOSED,
      NO_RECIPIENTS,
    );
    answers.lost = 1;
    await logPauseAnswer(answers, closed ?? pauseOf("x"), PauseResolution.Withdrawn);
    expect(await logOf()).toEqual([]);

    await sweep();

    expect(await logOf()).toMatchObject([{ resolution: PauseResolution.Withdrawn }]);
    expect(await pauses.findByTenantIdAndPauseId("default", "p-1")).toBeUndefined();
  });

  it("a taken answer's entry is written with its answer and who gave it", async () => {
    const { pauses, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-2", "run-1:clerk-agent:1:call-1"));
    await pauses.resolveByTenantIdAndPauseId(
      "default",
      "p-2",
      APPROVED_BY_MANAGER,
      CLOSED,
      NO_RECIPIENTS,
    );
    await pauses.markTakenByTenantIdAndPauseId("default", "p-2");

    await sweep();

    expect(await logOf()).toMatchObject([
      {
        resolution: PauseResolution.Replied,
        actor: { id: "manager-17" },
        decision: { approved: true },
      },
    ]);
    expect(await pauses.findByTenantIdAndPauseId("default", "p-2")).toBeUndefined();
  });

  it("#1197: a channel's decision whose log write was lost is written `decided`, not `replied`", async () => {
    const { pauses, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-d", "run-1:clerk-agent:1:call-1"));
    const decision: PauseAnswer = {
      decision: { approved: true },
      actor: { id: "refund-channel" },
      byDelegate: true,
    };
    await pauses.resolveByTenantIdAndPauseId("default", "p-d", decision, CLOSED, NO_RECIPIENTS);
    await pauses.markTakenByTenantIdAndPauseId("default", "p-d");

    await sweep();

    expect(await logOf()).toMatchObject([
      { resolution: PauseResolution.Decided, actor: { id: "refund-channel" } },
    ]);
  });

  it("a not-taken close whose mark was lost: the entry is written not taken, the answer kept", async () => {
    const { pauses, answers, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-3", "run-1:clerk-agent:1:call-1"));
    await pauses.resolveByTenantIdAndPauseId(
      "default",
      "p-3",
      APPROVED_BY_MANAGER,
      CLOSED,
      NO_RECIPIENTS,
    );
    const closed = await pauses.closeUntakenByTenantIdAndPauseId(
      "default",
      "p-3",
      PauseResolution.TreeEnded,
      CLOSED,
      NO_RECIPIENTS,
    );
    answers.lost = 1;
    await logPauseNotTaken(answers, closed ?? pauseOf("x"));

    await sweep();

    expect(await logOf()).toMatchObject([
      { isTaken: false, resolution: PauseResolution.TreeEnded, actor: { id: "manager-17" } },
    ]);
  });

  it("a present entry is not rewritten: a not-taken one stays so, once", async () => {
    const { pauses, answers, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-4", "run-1:clerk-agent:1:call-1"));
    await pauses.resolveByTenantIdAndPauseId(
      "default",
      "p-4",
      APPROVED_BY_MANAGER,
      CLOSED,
      NO_RECIPIENTS,
    );
    const closed = await pauses.closeUntakenByTenantIdAndPauseId(
      "default",
      "p-4",
      PauseResolution.Cancelled,
      CLOSED,
      NO_RECIPIENTS,
    );
    await logPauseNotTaken(answers, closed ?? pauseOf("x"));
    const before = await logOf();

    await sweep();

    expect(await logOf()).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it("a record still inside its retention is neither logged nor removed", async () => {
    const { pauses, answers, sweep, logOf } = setUp();
    await pauses.findOrCreateByStepKey(pauseOf("p-5", "run-1:clerk-agent:1:call-1"));
    await pauses.cancelByTenantIdAndPauseId(
      "default",
      "p-5",
      PauseResolution.Cancelled,
      new Date(),
      NO_RECIPIENTS,
    );
    answers.lost = 0;

    await sweep();

    expect(await logOf()).toEqual([]);
    expect((await pauses.findByTenantIdAndPauseId("default", "p-5"))?.status).toBe(
      PauseStatus.Cancelled,
    );
  });

  it("a backlog of more than one page closed in the same millisecond: every entry written before any record is removed", async () => {
    const { pauses, answers, sweep, logOf } = setUp();
    const total = REPAIR_PAGE * 2 + 5;
    for (let index = 0; index < total; index += 1) {
      const id = `p-b-${String(index)}`;
      await pauses.findOrCreateByStepKey(pauseOf(id, `run-1:clerk-agent:1:call-${String(index)}`));
      await pauses.cancelByTenantIdAndPauseId(
        "default",
        id,
        PauseResolution.Cancelled,
        CLOSED,
        NO_RECIPIENTS,
      );
    }
    answers.lost = total; // every close's own log write was lost
    for (const pause of await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1"))
      await logPauseAnswer(answers, pause, PauseResolution.Cancelled);
    expect(await logOf()).toEqual([]);
    // no record may go before its entry: the removal is refused to see a removal first
    const removedWith: number[] = [];
    const remove = pauses.deleteByResolvedAtBefore.bind(pauses);
    pauses.deleteByResolvedAtBefore = async (cutoff) => {
      removedWith.push((await logOf()).length);
      await remove(cutoff);
    };

    await sweep();

    expect(removedWith).toEqual([total]);
    expect(await logOf()).toHaveLength(total);
    expect(await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1")).toEqual([]);
  });
});

describe("#946: a reassigned pause writes no entry of its own", () => {
  it("the retention skips it whatever the order: the step's entry is its replacement's answer", async () => {
    const { answers, logOf } = setUp();
    const reassigned = {
      ...pauseOf("pause-a"),
      status: PauseStatus.Cancelled,
      resolution: PauseResolution.Reassigned,
      resolvedAt: CLOSED,
      reassignedTo: "pause-b",
    };
    const store = {
      findClosedByResolvedAtBefore: () => Promise.resolve({ pauses: [reassigned] }),
      deleteByResolvedAtBefore: () => Promise.resolve(),
    };

    await removeClosedPauses(store, answers, new Date(CLOSED.getTime() + hours(24)));

    expect(await logOf()).toEqual([]);
  });
});

describe("#1689: removeClosedPauses refusal handling and cutoff narrowing", () => {
  it("keeps cutoff on refused pause without resolvedAt, keeps earliest when a later pause is also refused, and rethrows non-Erased errors", async () => {
    const cutoff = new Date(CLOSED.getTime() + hours(24));
    const earlier = new Date(CLOSED.getTime() + hours(1));
    const later = new Date(CLOSED.getTime() + hours(2));
    let removedBefore: Date | undefined;

    const store = (pauses: readonly object[]) => ({
      findClosedByResolvedAtBefore: () => Promise.resolve({ pauses } as never),
      deleteByResolvedAtBefore: (at: Date) => {
        removedBefore = at;
        return Promise.resolve();
      },
    });
    const eraseRefusing = {
      savePauseAnswer: () => Promise.reject(new ExecutionError.Erased({ message: "erased" })),
      markPauseAnswerNotTaken: () => Promise.resolve(),
      findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve([]),
    };
    const closed = (id: string, resolvedAt?: Date) => ({
      ...pauseOf(id),
      status: PauseStatus.Resolved,
      resolution: PauseResolution.Replied,
      answer: APPROVED_BY_MANAGER,
      ...(resolvedAt === undefined ? {} : { resolvedAt }),
    });

    await removeClosedPauses(store([closed("p-no-date")]), eraseRefusing, cutoff);
    expect(removedBefore).toEqual(cutoff);

    await removeClosedPauses(
      store([closed("p-at-cutoff", new Date(cutoff.getTime()))]),
      eraseRefusing,
      cutoff,
    );
    expect(removedBefore).toBe(cutoff);

    await removeClosedPauses(
      store([closed("p-early", earlier), closed("p-late", later)]),
      eraseRefusing,
      cutoff,
    );
    expect(removedBefore).toEqual(earlier);

    const boom = new Error("disk down");
    removedBefore = undefined;
    await expect(
      removeClosedPauses(
        store([closed("p-boom", earlier)]),
        {
          savePauseAnswer: () => Promise.reject(boom),
          markPauseAnswerNotTaken: () => Promise.resolve(),
          findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve([]),
        },
        cutoff,
      ),
    ).rejects.toBe(boom);
    expect(removedBefore).toBeUndefined();
  });
});
