/**
 * #1620 AC1 — `ReadThroughRecordRepository`, method by method: what a dry run reads is production's
 * rows and its own merged in time order, what it writes is the overlay's alone, and a thread a dry run
 * writes to is taken over from production (its owner and workflow) on the first write.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReadThroughRecordRepository } from "../../src/app/dry-run-stores.js";
import { inShadowRun } from "../../src/experiments/shadow-run.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { NewSummary, NewTurn } from "../../src/turns/index.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { seconds, usd } from "../../src/units/index.js";

const WORKFLOW = "checkout-workflow";
const TENANT = "default";

const turn = (runId: string, threadId = "t-1"): NewTurn => ({
  runId,
  threadId,
  tenantId: TENANT,
  workflow: WORKFLOW,
  task: "task",
  replyWith: "reply",
  status: "answered",
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0.01),
  promptVersion: "p1",
  modelVersion: "m1",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

const summary = (text: string, turnId: string, memory = "m"): NewSummary => ({
  tenantId: TENANT,
  threadId: "t-1",
  workflow: WORKFLOW,
  memory,
  fromTurnId: turnId,
  toTurnId: turnId,
  turns: 1,
  text,
  costUsd: usd(0.01),
});

let clock: VirtualClock;
let production: InMemoryExecutionRecordRepository;
let overlay: InMemoryExecutionRecordRepository;
let through: ReadThroughRecordRepository;

const tick = async (): Promise<void> => clock.advance(seconds(1));

/** Production holds `run-1`, `run-2` of thread t-1 (owner u-1); the overlay then gets `run-3`. */
async function seeded(): Promise<void> {
  await production.createThread({
    workflow: WORKFLOW,
    tenantId: TENANT,
    threadId: "t-1",
    ownerId: "u-1",
  });
  await tick();
  await production.append(turn("run-1"));
  await tick();
  await production.append(turn("run-2"));
  await tick();
}

beforeEach(() => {
  clock = new VirtualClock();
  production = new InMemoryExecutionRecordRepository(clock, new RandomIdGenerator());
  overlay = new InMemoryExecutionRecordRepository(clock, new RandomIdGenerator());
  through = new ReadThroughRecordRepository(production, overlay);
});

describe("#1620 AC1 threads", () => {
  it("AC1: a thread exists if either side has it; its owner is the overlay's, else production's", async () => {
    await seeded();

    expect(await through.hasThread(WORKFLOW, TENANT, "t-1")).toBe(true);
    expect(await through.hasThread(WORKFLOW, TENANT, "t-none")).toBe(false);
    expect(await through.threadOwner(WORKFLOW, TENANT, "t-1")).toEqual(
      await production.threadOwner(WORKFLOW, TENANT, "t-1"),
    );
    expect((await through.threadOwner(WORKFLOW, TENANT, "t-1"))?.owner).toBe("u-1");
    await overlay.createThread({
      workflow: WORKFLOW,
      tenantId: TENANT,
      threadId: "t-o",
      ownerId: "u-9",
    });
    expect(await through.hasThread(WORKFLOW, TENANT, "t-o")).toBe(true);
    expect(await production.hasThread(WORKFLOW, TENANT, "t-o")).toBe(false);
    expect((await through.threadOwner(WORKFLOW, TENANT, "t-o"))?.owner).toBe("u-9");
  });

  it("AC1: ping is production's", async () => {
    await expect(through.ping()).resolves.toBeUndefined();
  });

  it("AC1: the first append takes the thread over with its production owner, once", async () => {
    await seeded();

    await through.append(turn("run-3"));
    await through.append(turn("run-4"));

    expect((await overlay.threadOwner(WORKFLOW, TENANT, "t-1"))?.owner).toBe("u-1");
    expect((await overlay.lastTurns(TENANT, "t-1", 10)).map((one) => one.runId)).toEqual([
      "run-3",
      "run-4",
    ]);
    expect(await production.lastTurns(TENANT, "t-1", 10)).toHaveLength(2);
  });

  it("AC1: appendIfRunAbsent takes the thread over, writes the overlay's alone, and finds its own run again", async () => {
    await seeded();

    const first = await through.appendIfRunAbsent(turn("run-3"));
    const again = await through.appendIfRunAbsent(turn("run-3"));

    expect(first.isNew).toBe(true);
    expect(again.isNew).toBe(false);
    expect(again.turn.runId).toBe("run-3");
    expect((await overlay.threadOwner(WORKFLOW, TENANT, "t-1"))?.owner).toBe("u-1");
    expect((await overlay.lastTurns(TENANT, "t-1", 10)).map((one) => one.runId)).toEqual(["run-3"]);
    expect(await production.lastTurns(TENANT, "t-1", 10)).toHaveLength(2);
  });

  it("AC1: a thread nobody owns is taken over with no owner", async () => {
    await production.createThread({ workflow: WORKFLOW, tenantId: TENANT, threadId: "t-2" });

    await through.append(turn("run-x", "t-2"));

    expect((await overlay.threadOwner(WORKFLOW, TENANT, "t-2"))?.owner).toBeUndefined();
  });

  it("AC1: a thread the dry run created is not taken over again", async () => {
    const id = await through.createThread({ workflow: WORKFLOW, tenantId: TENANT, ownerId: "u-5" });

    await through.append({ ...turn("run-n", id) });

    expect((await overlay.threadOwner(WORKFLOW, TENANT, id))?.owner).toBe("u-5");
    expect(await production.hasThread(WORKFLOW, TENANT, id)).toBe(false);
  });

  it("AC1: another tenant's same thread id is a thread of its own", async () => {
    await seeded();

    await through.append({ ...turn("run-o"), tenantId: "other" });

    expect(await overlay.hasThread(WORKFLOW, "other", "t-1")).toBe(true);
    expect(await overlay.hasThread(WORKFLOW, TENANT, "t-1")).toBe(false);
  });
});

describe("#1620 AC1 turns", () => {
  it("AC1: lastTurns merges production and overlay in time order and keeps the last `limit`", async () => {
    await seeded();
    await through.append(turn("run-3"));

    expect((await through.lastTurns(TENANT, "t-1", 10)).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
    ]);
    expect((await through.lastTurns(TENANT, "t-1", 2)).map((one) => one.runId)).toEqual([
      "run-2",
      "run-3",
    ]);
  });

  it("AC1: byIds and findByTenantIdAndRunId read both sides", async () => {
    await seeded();
    const own = await through.append(turn("run-3"));
    const real = (await production.lastTurns(TENANT, "t-1", 1))[0];

    expect((await through.byIds([own.id, real?.id ?? ""])).map((one) => one.runId).sort()).toEqual([
      "run-2",
      "run-3",
    ]);
    expect((await through.findByTenantIdAndRunId(TENANT, "run-3"))?.id).toBe(own.id);
    expect((await through.findByTenantIdAndRunId(TENANT, "run-1"))?.runId).toBe("run-1");
    expect(await through.findByTenantIdAndRunId(TENANT, "run-none")).toBeUndefined();
  });

  it("AC1: a run found in both is the overlay's", async () => {
    await seeded();
    await through.append({ ...turn("run-1"), task: "again" });

    expect((await through.findByTenantIdAndRunId(TENANT, "run-1"))?.task).toBe("again");
  });

  it("AC1: complete, completeIfStatus and completeUnlessInterrupted end the overlay's turn only", async () => {
    await seeded();
    const own = await through.append({ ...turn("run-3"), status: "running" });
    const outcome = {
      replyWith: "done",
      status: "answered" as const,
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0.02),
    };

    await through.complete(own.id, outcome);
    expect((await overlay.byIds([own.id]))[0]?.replyWith).toBe("done");
    const second = await through.append({ ...turn("run-4"), status: "running" });
    expect(await through.completeIfStatus(second.id, ExecutionRecordStatus.Running, outcome)).toBe(
      true,
    );
    expect(await through.completeIfStatus(second.id, ExecutionRecordStatus.Running, outcome)).toBe(
      false,
    );
    const third = await through.append({ ...turn("run-5"), status: "running" });
    expect(await through.completeUnlessInterrupted(third.id, outcome)).toBe(true);
    expect(
      (await production.lastTurns(TENANT, "t-1", 10)).every((one) => one.runId?.match(/run-[12]$/)),
    ).toBe(true);
  });

  it("AC1: the open roots of a thread are the run's own: production's are never asked for a dry run's cancel or stop", async () => {
    await seeded();
    await production.append({ ...turn("run-live"), status: "running" });
    await through.append({ ...turn("run-3"), status: "running" });
    const asked = vi.spyOn(production, "findOpenRootsByThread");

    const open = await through.findOpenRootsByThread(TENANT, "t-1");

    expect(open.map((one) => one.runId)).toEqual(["run-3"]);
    expect(asked).not.toHaveBeenCalled();
  });

  it("AC1: findByStatus and deleteIdleThreads see the overlay only", async () => {
    await seeded();
    await through.append({ ...turn("run-3"), status: "running" });

    const page = await through.findByStatus({
      tenantId: TENANT,
      status: "running",
      limit: 10,
    } as never);

    expect(page.items.map((one) => one.runId)).toEqual(["run-3"]);
    expect(await through.deleteIdleThreads(new Map(), () => Promise.resolve(true))).toBe(0);
    expect(await production.hasThread(WORKFLOW, TENANT, "t-1")).toBe(true);
  });
});

describe("#1620 AC1 memory", () => {
  it("AC1: uncovered is production's turns until a summary of the run covers them, then the overlay's own", async () => {
    await seeded();
    const own = await through.append(turn("run-3"));
    expect((await through.uncovered(TENANT, "t-1", "m")).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
    ]);

    await through.addSummary(summary("s", own.id));
    await tick();
    await through.append(turn("run-4"));

    expect((await through.uncovered(TENANT, "t-1", "m")).map((one) => one.runId)).toEqual([
      "run-4",
    ]);
    expect((await through.uncovered(TENANT, "t-1", "other-memory")).length).toBe(4);
  });

  it("AC1: before reads production for a production turn and merges for an overlay one", async () => {
    await seeded();
    const real = await production.lastTurns(TENANT, "t-1", 10);
    const own = await through.append(turn("run-3"));

    expect(
      (await through.before(TENANT, "t-1", real[1]?.id ?? "", 5)).map((one) => one.runId),
    ).toEqual(["run-1"]);
    expect((await through.before(TENANT, "t-1", own.id, 5)).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
    ]);
    expect((await through.before(TENANT, "t-1", own.id, 1)).map((one) => one.runId)).toEqual([
      "run-2",
    ]);
  });

  it("AC1: turnNumber counts production's turns before an overlay turn", async () => {
    await seeded();
    const real = await production.lastTurns(TENANT, "t-1", 10);
    const own = await through.append(turn("run-3"));
    const second = await through.append(turn("run-4"));

    expect(await through.turnNumber(TENANT, "t-1", real[0]?.id ?? "")).toBe(1);
    expect(await through.turnNumber(TENANT, "t-1", real[1]?.id ?? "")).toBe(2);
    expect(await through.turnNumber(TENANT, "t-1", own.id)).toBe(3);
    expect(await through.turnNumber(TENANT, "t-1", second.id)).toBe(4);
  });

  it("AC1: summaries are the overlay's; latest and count merge both sides in time order", async () => {
    await seeded();
    const [real, later] = await production.lastTurns(TENANT, "t-1", 2);
    const own = await through.append(turn("run-3"));
    const next = await through.append(turn("run-4"));
    await production.addSummary(summary("real-1", real?.id ?? ""));
    await tick();
    await through.addSummary(summary("own-1", own.id));
    await tick();
    await production.addSummary(summary("real-2", later?.id ?? ""));
    await tick();
    await through.addSummary(summary("own-2", next.id));

    expect((await through.latestSummaries(TENANT, "t-1", "m", 10)).map((one) => one.text)).toEqual([
      "real-1",
      "own-1",
      "real-2",
      "own-2",
    ]);
    expect((await through.latestSummaries(TENANT, "t-1", "m", 2)).map((one) => one.text)).toEqual([
      "real-2",
      "own-2",
    ]);
    expect(await through.summaryCount(TENANT, "t-1", "m")).toBe(4);
    expect(await production.summaryCount(TENANT, "t-1", "m")).toBe(2);
    expect(await through.summaryCount(TENANT, "t-1", "other")).toBe(0);
  });
});

describe("#1620 AC1 status history and pause answers", () => {
  it("AC1: statusHistory is production's then the overlay's; forgetting it forgets the overlay's only", async () => {
    await seeded();
    await through.append(turn("run-3"));
    const real = (await production.statusHistory(TENANT, "t-1")).length;
    const own = (await overlay.statusHistory(TENANT, "t-1")).length;

    expect((await through.statusHistory(TENANT, "t-1")).length).toBe(real + own);
    await through.forgetStatusHistory(TENANT, "t-1");
    expect((await overlay.statusHistory(TENANT, "t-1")).length).toBe(0);
    expect((await production.statusHistory(TENANT, "t-1")).length).toBe(real);
  });

  it("AC1: a pause answer is the overlay's; the answers of a root are both sides'", async () => {
    const answer = (responder: string, key: string) => answerOf(responder, true, key);
    await production.savePauseAnswer(TENANT, "root", answer("real", "k-real"));

    await through.savePauseAnswer(TENANT, "root", answer("own", "k-own"));
    await through.markPauseAnswerNotTaken(TENANT, "root", answer("own", "k-own"));

    const found = await through.findPauseAnswersByTenantIdAndRootExecutionId(TENANT, "root");
    expect(found.map((one) => one.actor?.id)).toEqual(["real", "own"]);
    expect(
      await production.findPauseAnswersByTenantIdAndRootExecutionId(TENANT, "root"),
    ).toHaveLength(1);
  });

  it("AC1: the builds are the overlay's", () => {
    expect(through.builds).toBe(overlay.builds);
  });
});

describe("#1620 AC1 the takeover of a thread, and the order of what is read", () => {
  it("AC1: tenant and thread are two parts of a key: ('ab', 'c') and ('a', 'bc') are two threads", async () => {
    for (const [tenantId, threadId, ownerId] of [
      ["ab", "c", "u-1"],
      ["a", "bc", "u-2"],
    ] as const)
      await production.createThread({ workflow: WORKFLOW, tenantId, threadId, ownerId });

    await through.append({ ...turn("run-1", "c"), tenantId: "ab" });
    await through.append({ ...turn("run-2", "bc"), tenantId: "a" });

    expect((await overlay.threadOwner(WORKFLOW, "ab", "c"))?.owner).toBe("u-1");
    expect((await overlay.threadOwner(WORKFLOW, "a", "bc"))?.owner).toBe("u-2");
  });

  it("AC1: a thread is looked into once: the second append does not ask again, a created one is never asked", async () => {
    await seeded();
    const hasThread = vi.spyOn(overlay, "hasThread");
    const owner = vi.spyOn(production, "threadOwner");

    await through.append(turn("run-3"));
    await through.append(turn("run-4"));

    expect(hasThread).toHaveBeenCalledTimes(1);
    expect(owner).toHaveBeenCalledTimes(1);
    const id = await through.createThread({ workflow: WORKFLOW, tenantId: TENANT, ownerId: "u-5" });
    hasThread.mockClear();
    await through.append(turn("run-5", id));
    expect(hasThread).not.toHaveBeenCalled();
  });

  it("AC1: a thread the overlay already has is not taken over again, nor its owner changed", async () => {
    await seeded();
    await overlay.createThread({
      workflow: WORKFLOW,
      tenantId: TENANT,
      threadId: "t-1",
      ownerId: "u-X",
    });

    await through.append(turn("run-3"));

    expect((await overlay.threadOwner(WORKFLOW, TENANT, "t-1"))?.owner).toBe("u-X");
  });

  it("AC1: a turn production gets while the dry run goes on is read in its place in time", async () => {
    await seeded();
    await through.append(turn("run-3"));
    await tick();
    await production.append(turn("run-4"));

    expect((await through.lastTurns(TENANT, "t-1", 10)).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
      "run-4",
    ]);
    expect((await through.lastTurns(TENANT, "t-1", 3)).map((one) => one.runId)).toEqual([
      "run-2",
      "run-3",
      "run-4",
    ]);
    expect((await through.uncovered(TENANT, "t-1", "m")).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
      "run-4",
    ]);
  });

  it("AC1: before merges and keeps the nearest `limit`", async () => {
    await seeded();
    await through.append(turn("run-3"));
    await tick();
    const last = await through.append(turn("run-4"));

    expect((await through.before(TENANT, "t-1", last.id, 2)).map((one) => one.runId)).toEqual([
      "run-2",
      "run-3",
    ]);
    expect((await through.before(TENANT, "t-1", last.id, 10)).map((one) => one.runId)).toEqual([
      "run-1",
      "run-2",
      "run-3",
    ]);
  });

  it("AC1: the answers are written to the overlay, with the call's own arguments", async () => {
    const save = vi.spyOn(overlay, "savePauseAnswer");
    const mark = vi.spyOn(overlay, "markPauseAnswerNotTaken");
    const kept = vi.spyOn(production, "savePauseAnswer");
    const answer = answerOf("own", true, "k-own");

    await through.savePauseAnswer(TENANT, "root", answer);
    await through.markPauseAnswerNotTaken(TENANT, "root", answer);

    expect(save).toHaveBeenCalledWith(TENANT, "root", answer);
    expect(mark).toHaveBeenCalledWith(TENANT, "root", answer);
    expect(kept).not.toHaveBeenCalled();
  });
});

describe("#1620 AC1 pruning a thread's turns", () => {
  it("AC1: it prunes the overlay's turns only: production's keep every turn", async () => {
    await seeded();
    for (const run of ["run-3", "run-4", "run-5"]) {
      await through.append(turn(run));
      await tick();
    }
    const prune = vi.spyOn(overlay, "pruneThreadTurns");
    const kept = vi.spyOn(production, "pruneThreadTurns");

    const { removed } = await through.pruneThreadTurns(TENANT, "t-1", [{ maxTurns: 1 }]);

    expect(prune).toHaveBeenCalledWith(TENANT, "t-1", [{ maxTurns: 1 }]);
    expect(kept).not.toHaveBeenCalled();
    expect(removed).toBe(2);
    expect(await production.lastTurns(TENANT, "t-1", 10)).toHaveLength(2);
  });
});

describe("#1665: the thread a shadow run reads", () => {
  const shadowOf = (sourceExecutionId: string) => ({
    ...{ experimentId: "exp-1", variantId: "v1", sourceExecutionId },
  });

  it("ends before the live execution it mirrors: neither that turn nor a later one is shown", async () => {
    await seeded();
    await production.append(turn("run-later"));
    await tick();
    const own = await through.append(turn("run-shadow"));

    await inShadowRun(shadowOf("run-2"), async () => {
      const runs = (turns: readonly { readonly runId: string | null }[]) =>
        turns.map(({ runId }) => runId);
      expect(runs(await through.lastTurns(TENANT, "t-1", 10))).toEqual(["run-1", "run-shadow"]);
      expect(runs(await through.uncovered(TENANT, "t-1", "m"))).toEqual(["run-1", "run-shadow"]);
      expect(runs(await through.before(TENANT, "t-1", own.id, 10))).toEqual(["run-1"]);
      expect(await through.turnNumber(TENANT, "t-1", own.id)).toBe(2);
    });
  });

  it("still ends there when more later turns were added than are asked for", async () => {
    await seeded();
    for (const runId of ["later-1", "later-2", "later-3"]) {
      await production.append(turn(runId));
      await tick();
    }

    const seen = await inShadowRun(shadowOf("run-2"), () => through.lastTurns(TENANT, "t-1", 1));

    expect(seen.map(({ runId }) => runId)).toEqual(["run-1"]);
  });

  it("is the whole thread when the live execution left no turn", async () => {
    await seeded();

    const seen = await inShadowRun(shadowOf("gone"), () => through.lastTurns(TENANT, "t-1", 1));

    expect(seen.map(({ runId }) => runId)).toEqual(["run-2"]);
  });
});
