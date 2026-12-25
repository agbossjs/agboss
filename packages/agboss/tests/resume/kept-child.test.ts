import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChildPlacement } from "../../src/index.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { hours, seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { Deployments, settle, type Pod } from "./deployments.js";
import {
  buildQuestion,
  questionLog,
  resetQuestionLog,
  type QuestionOptions,
} from "./queued-questions.js";

/**
 * #1614: a child kept in the queue with an answer the running workers cannot use does not stop the rest of its tree. Another person's answer
 * is taken, another question's deadline is kept, a pause and a cancel hold, and the child goes on once a worker that fits comes.
 */
const deployments = new Deployments();
const { path } = sqliteFilePerTest();
beforeEach(() => {
  deployments.reset();
  resetLogged();
  resetQuestionLog();
});
afterEach(() => deployments.close());

const processEnv = { AGBOSS_SQLITE_TEST_PATH: path };
const NOTED = { approved: true, note: "up to 5 only" };

async function deploy(options: QuestionOptions) {
  const build = buildQuestion({ placement: ChildPlacement.OtherWorker, ...options });
  return { ...(await deployments.start(build.app, { processEnv })), start: build.Start };
}

/** Drives the clock while `work` runs. */
async function driven<T>(work: Promise<T>): Promise<T> {
  const running = new Set([work]);
  const seen = work.finally(() => {
    running.clear();
  });
  seen.catch(() => undefined);
  for (let second = 0; second < 300 && running.size > 0; second += 1) {
    await deployments.clock.advance(seconds(1));
    await settle();
  }
  return seen;
}

async function looks(count: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    await deployments.clock.advance(seconds(31));
    await settle();
  }
}

const pauseAt = async (pod: Pod, id: string, step: string) =>
  (await pod.pauses(id)).find(
    (pause) => pause.step.includes(step) && pause.reassignedTo === undefined,
  );

/** How many warnings that say `why` each of `count` hours brings. */
async function toldInHours(count: number, why: string): Promise<number[]> {
  const told = () =>
    logged.filter((entry) => entry.code === "recovery.incompatible" && entry.message.includes(why))
      .length;
  const perHour: number[] = [];
  for (let hour = 0; hour < count; hour += 1) {
    const before = told();
    await deployments.clock.advance(hours(1));
    await looks(2);
    perHour.push(told() - before);
  }
  return perHour;
}

/** The review's answer is recorded and the only other worker cannot use it: the review is kept in the queue. */
async function kept(extra: QuestionOptions) {
  const fitting = { ...extra, isNoted: true };
  const holder = await deploy(fitting);
  const helper = await deploy(fitting);
  const { threadId, executionId: id } = await driven(
    execute(holder.app, holder.start, { order: "o-1" }),
  );
  await helper.app.close();
  const old = await deploy(extra);
  if (extra.hasDesk === true) {
    const first = await pauseAt(holder, id, "review-order");
    await holder.app.reassignPause(
      { pauseId: first?.pauseId ?? "", channel: "review-desk-channel" },
      {},
    );
  }
  const review = await pauseAt(holder, id, "review-order");
  await driven(holder.app.resume({ pauseId: review?.pauseId ?? "", decision: NOTED }));
  await looks(1);
  const child = await holder.child(review?.executionId ?? "");
  expect(child?.status).toBe(ExecutionRecordStatus.Queued);
  expect(questionLog.ranOn).toEqual([]);
  return { holder, old, threadId, id, fitting };
}

describe.each([
  ["in memory", false],
  ["on SQLite", true],
])("#1614 a tree whose child is kept in the queue, %s", (_store, isSqlite) => {
  it("takes the answer to its other question, and the child's once a worker fits", async () => {
    const { holder, id, fitting } = await kept({ isSqlite, isBeside: true });
    const beside = await pauseAt(holder, id, "beside");
    await holder.app.enqueueResume({ pauseId: beside?.pauseId ?? "", decision: { isFine: true } });
    await looks(4);

    expect((await pauseAt(holder, id, "beside"))?.status).toBe(PauseStatus.Taken);
    expect((await pauseAt(holder, id, "review-order"))?.status).toBe(PauseStatus.Resolved);
    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Running);
    const tries = holder.tries(id);
    await looks(6);
    expect(holder.tries(id)).toBe(tries);

    await deploy(fitting);
    await looks(4);
    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Answered);
    expect(questionLog.ranOn.map((ran) => ran.note)).toEqual([NOTED.note]);
  });

  it("expires its other question in time", async () => {
    const { holder, id, fitting } = await kept({ isSqlite, isBeside: true });
    await deployments.clock.advance(hours(2));
    await settle();
    await looks(4);

    expect((await pauseAt(holder, id, "beside"))?.status).toBe(PauseStatus.Taken);
    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Running);

    await deploy(fitting);
    await looks(4);
    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Answered);
    expect(questionLog.ranOn).toHaveLength(1);
  });

  it.each([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "runs nothing of the child while it is paused (%s), and all of it after the unpause",
    async (mode) => {
      const { holder, threadId, id, fitting } = await kept({ isSqlite });
      await holder.app.pause(threadId, { mode });
      await looks(1);
      await deploy(fitting);
      await looks(4);
      expect(questionLog.ranOn).toEqual([]);

      await driven(holder.app.unpause(threadId));
      await looks(4);
      expect(await holder.status(id)).toBe(ExecutionRecordStatus.Answered);
      expect(questionLog.ranOn).toHaveLength(1);
    },
  );

  it("keeps the answer of a question that was moved to another channel, and hands it to a worker that fits", async () => {
    const { holder, id, fitting } = await kept({ isSqlite, hasDesk: true });
    await looks(4);
    expect((await holder.app.listHeld({})).items).toEqual([]);

    await deploy(fitting);
    await looks(4);
    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Answered);
    expect(questionLog.ranOn.map((ran) => ran.note)).toEqual([NOTED.note]);
  });

  it("is told of every hour by its holder, and by a build that cannot use the answer once the holder is gone", async () => {
    const { holder, old, id } = await kept({ isSqlite });
    expect(await toldInHours(2, "is taken by no worker")).toEqual([1, 1]);

    await holder.app.close();
    expect(await toldInHours(2, "does not fit this build's form")).toEqual([1, 1]);
    expect(await old.status(id)).toBe(ExecutionRecordStatus.Running);
    expect(questionLog.ranOn).toEqual([]);
  });

  it("runs nothing of the child once it is cancelled", async () => {
    const { holder, threadId, id, fitting } = await kept({ isSqlite });
    await driven(holder.app.cancel(threadId));
    await deploy(fitting);
    await looks(4);

    expect(await holder.status(id)).toBe(ExecutionRecordStatus.Cancelled);
    expect(questionLog.ranOn).toEqual([]);
  });
});
