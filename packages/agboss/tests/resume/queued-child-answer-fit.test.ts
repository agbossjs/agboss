import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { days, seconds } from "../../src/units/index.js";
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
 * #1614: a child on any instance whose person answered in a newer build's form. An older build never goes on with it, however often it
 * looks; an instance of the newer build finds it on its own, whether the older one still runs or not, and the whole tree finishes.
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

async function deploy(options: QuestionOptions, role?: ExecutionRole) {
  const build = buildQuestion(options);
  return { ...(await deployments.start(build.app, { role, processEnv })), start: build.Start };
}

async function looks(count: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    await deployments.clock.advance(seconds(31));
    await settle();
  }
}

/** The answer, given through a front of the newer build that is gone since. */
async function answered(isSqlite: boolean, pauseId: string): Promise<void> {
  const front = await deploy({ isSqlite, isNoted: true }, ExecutionRole.Api);
  await front.app.enqueueResume({ pauseId, decision: NOTED });
  await front.app.close();
}

/** The child rests at its question, and is answered there. */
async function answeredAtRest(isSqlite: boolean) {
  const old = await deploy({ isSqlite });
  const paused = await execute(old.app, old.start, ORDER);
  await answered(isSqlite, answerOf(paused, NOTED).pauseId);
  return { old, paused };
}

/** The child's step finds the answer itself: it was recorded while its channel was still sending. */
async function answeredWhileSent(isSqlite: boolean) {
  const old = await deploy({ isSqlite });
  let sent = (): void => undefined;
  questionLog.gate = new Promise((resolve) => {
    sent = resolve;
  });
  const running = execute(old.app, old.start, ORDER);
  await vi.waitFor(() => {
    expect(questionLog.asked).toHaveLength(1);
  });
  await answered(isSqlite, questionLog.asked[0] ?? "");
  sent();
  return { old, paused: await running };
}

describe.each([
  ["in memory", false],
  ["on SQLite", true],
])("#1614 a queued child answered in a newer build's form, %s", (_store, isSqlite) => {
  describe.each([
    ["at its rest", answeredAtRest],
    ["while its question was being sent", answeredWhileSent],
  ])("%s", (_when, parkedOf) => {
    it.each([
      ["goes on running", false],
      ["has stopped", true],
    ])(
      "is taken by a new instance of the newer build when the older one %s",
      async (_, isStopped) => {
        const { old, paused } = await parkedOf(isSqlite);
        const id = paused.executionId;
        const childId = (await old.pauses(id))[0]?.executionId ?? "";
        await looks(1);
        const tries = [old.tries(id), old.tries(childId)];
        await looks(4);

        // left alone: no take of the tree, no claim of the child, told once
        expect(await old.status(id)).toBe(ExecutionRecordStatus.Running);
        expect([old.tries(id), old.tries(childId)]).toEqual(tries);
        expect((await old.child(childId))?.status).toBe(ExecutionRecordStatus.Paused);
        expect(questionLog.ranOn).toEqual([]);
        expect(incompatible()).toHaveLength(1);
        if (isStopped) await old.app.close();

        const next = await deploy({ isSqlite, isNoted: true });
        await looks(2);

        expect(await next.status(id)).toBe(ExecutionRecordStatus.Answered);
        expect(questionLog.ranOn).toEqual([{ instanceId: next.instanceId, note: NOTED.note }]);
        expect(questionLog.asked).toHaveLength(1);
        expect(incompatible()).toHaveLength(1);
      },
    );
  });
});

describe("#1614 the default a task gives itself when nobody answers", () => {
  /** An order nobody reviews in time, on a build whose task answers with `byDefault`. */
  async function expired(byDefault: Readonly<Record<string, unknown>>) {
    const old = await deploy({ byDefault });
    const paused = await execute(old.app, old.start, ORDER);
    await deployments.clock.advance(days(1));
    await looks(2);
    return { old, id: paused.executionId };
  }

  it("goes on in the build whose form it fits", async () => {
    const { old, id } = await expired({ approved: false });

    expect(await old.status(id)).toBe(ExecutionRecordStatus.Answered);
    expect(questionLog.ranOn).toHaveLength(1);
    expect(incompatible()).toEqual([]);
  });

  it("of a wrong form never leaves the execution waiting: the step fails, and the log says why", async () => {
    const { old, id } = await expired({ approved: "perhaps" });

    expect(await old.status(id)).toBe(ExecutionRecordStatus.Failed);
    expect(logged.map((entry) => entry.code)).toContain("pause.expiry-handler-failed");
  });
});
