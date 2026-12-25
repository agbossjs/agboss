import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChildPlacement } from "../../src/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { Deployments, settle } from "./deployments.js";
import {
  buildQuestion,
  questionLog,
  resetQuestionLog,
  type QuestionOptions,
} from "./queued-questions.js";

/**
 * #1614: the root's holder can use the answer, but the child waits on another worker, and the worker that claims it is of a build whose
 * form does not take the answer. That worker consumes nothing and fails nothing; a worker of a build that fits takes the answer when there is one.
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
const ORDER = { order: "o-1" };
const NOTED = { approved: true, note: "up to 5 only" };
const incompatible = () => logged.filter((entry) => entry.code === "recovery.incompatible");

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

describe.each([
  ["in memory", false],
  ["on SQLite", true],
])("#1614 an answer handed down to a child on another worker, %s", (_store, isSqlite) => {
  describe.each([
    ["a child", false],
    ["a child of a child", true],
  ])("%s", (_depth, isNested) => {
    const fitting = { isSqlite, isNested, isNoted: true };

    /** The order waits for its review; from now on the only other worker is of a build that does not know the note. */
    async function waiting() {
      const holder = await deploy(fitting);
      // two of them: a child of a child is on another worker than its parent, which is on another than the root
      const helpers = [await deploy(fitting), await deploy(fitting)];
      const paused = await driven(execute(holder.app, holder.start, ORDER));
      expect(paused.status).toBe("paused");
      return { holder, helpers, paused, id: paused.executionId };
    }

    async function answered() {
      const { holder, helpers, paused, id } = await waiting();
      for (const helper of helpers) await helper.app.close();
      const other = await deploy({ isSqlite, isNested });
      const out = await driven(holder.app.resume(answerOf(paused, NOTED)));
      return { holder, other, id, out };
    }

    it("is consumed by no build that cannot use it, fails nothing, and is told", async () => {
      const { holder, id, out } = await answered();
      expect(out.status).toBe("paused");
      await looks(1);
      const pause = (await holder.pauses(id))[0];
      const childId = pause?.executionId ?? "";
      const tries = [holder.tries(id), holder.tries(childId)];
      await looks(6);

      expect(await holder.status(id)).toBe(ExecutionRecordStatus.Running);
      expect((await holder.pauses(id)).map((each) => each.status)).toEqual([PauseStatus.Resolved]);
      expect(questionLog.ranOn).toEqual([]);
      expect(incompatible().length).toBeGreaterThan(0);
      // left alone from then on: nobody takes the tree or the child again and again
      expect([holder.tries(id), holder.tries(childId)]).toEqual(tries);
    });

    it("is taken by a worker of a build that fits when one starts later, once", async () => {
      const { holder, id } = await answered();
      await looks(3);
      const late = await deploy(fitting);
      await looks(4);

      expect(await holder.status(id)).toBe(ExecutionRecordStatus.Answered);
      // the review of a child is on another worker than that child: the holder of the root, which fits as well
      const { instanceId } = isNested ? holder : late;
      expect(questionLog.ranOn).toEqual([{ instanceId, note: NOTED.note }]);
      expect(questionLog.asked).toHaveLength(1);
      expect((await holder.pauses(id)).map((each) => each.status)).toEqual([PauseStatus.Taken]);
    });

    it("is taken once by workers of a third build that fits when the holder is gone", async () => {
      const { holder, id } = await answered();
      await looks(1);
      await holder.app.close();
      const third = { isSqlite, isNested, isSigned: true };
      const takers = [await deploy(third), await deploy(third)];
      await looks(6);

      // the child was kept for the snapshot of the holder that is gone: the new one queues it for its own
      expect(await takers[0]?.status(id)).toBe(ExecutionRecordStatus.Answered);
      expect(questionLog.ranOn.map((ran) => ran.note)).toEqual([NOTED.note]);
      expect(takers.map((pod) => pod.instanceId)).toContain(questionLog.ranOn[0]?.instanceId);
      expect(questionLog.asked).toHaveLength(1);
    });

    it("goes to the worker that fits when another one meets it first", async () => {
      const { holder, helpers, paused } = await waiting();
      await deploy({ isSqlite, isNested });
      const out = await driven(holder.app.resume(answerOf(paused, NOTED)));

      expect(out.status).toBe("finished");
      expect(questionLog.ranOn.map((ran) => ran.note)).toEqual([NOTED.note]);
      expect([holder, ...helpers].map((pod) => pod.instanceId)).toContain(
        questionLog.ranOn[0]?.instanceId,
      );
    });

    it("is acted on at once where every worker fits", async () => {
      const { holder, paused } = await waiting();
      const out = await driven(holder.app.resume(answerOf(paused, NOTED)));

      expect(out.status).toBe("finished");
      expect(questionLog.ranOn.map((ran) => ran.note)).toEqual([NOTED.note]);
      expect(incompatible()).toEqual([]);
    });
  });
});
