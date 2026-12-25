/**
 * #1925: an execution whose paused run the store does not keep — a newer one of its thread waits — with its record `running`, as
 * a resume that died before its answer leaves it. A build that may not continue it is refused, as with a stored paused run:
 * before the answer is recorded when its checkpoint can be read, else under the lease, and then the recorded answer waits for
 * a build that may.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import type { PausedRunBook } from "../../src/app/paused-runs.js";
import { channelRefusalOf } from "../../src/app/channel-answers.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import type { Class } from "../../src/components/injection.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { runningOutcome } from "../../src/run/execute.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { hours, seconds, usd } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { resetSharedDatabase, sharedPausedRun } from "../helpers/shared-infrastructure.js";
import {
  MailV1Application,
  MailV2Application,
  observed,
  SendEmail,
  sent,
  Start,
} from "./fixtures/mail.workflow.js";

/** While it is set, a call that holds no lease finds no pause in the checkpoint: the first pass has not written it yet. */
const checkpoint = vi.hoisted(() => ({ isBehind: false }));
vi.mock("../../src/app/rebuilt-run.js", async (importOriginal) => {
  const { rebuiltRunOf } = await importOriginal<typeof import("../../src/app/rebuilt-run.js")>();
  return {
    rebuiltRunOf: (...args: Parameters<typeof rebuiltRunOf>): PausedRunBook["find"] => {
      const find = rebuiltRunOf(...args);
      return (thread, of) => {
        if (!checkpoint.isBehind) return find(thread, of);
        checkpoint.isBehind = of?.isAtRest === true;
        return Promise.resolve(undefined);
      };
    },
  };
});

const THREAD = { threadId: "thread-1" };
/** The owner of the thread whose pause gets a deadline: who may change it. */
const OWNER = { ownerId: "owner-1" };
const YES = { approved: true };

function deployment(clock?: VirtualClock) {
  const book = new ScriptBook();
  const ask = callTool(SendEmail, { to: "boss@example.com" });
  book.scriptOf("agent:mailer-agent").thenReturn(ask, ask, replyWith("Sent."));
  const gateway = createScriptedGateway(book);
  const options = { processEnv: {}, gateway, withoutIdempotencyKeys: true as const };
  const keys = {
    registersBuild: true,
    idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
    piiTestKey: TEST_PSEUDONYM_KEY,
  };
  const seams = clock === undefined ? keys : { ...keys, clock };
  return async (application: Class) => (await builtApplicationOf(application, options, seams)).app;
}

const recordOf = (app: AnyTenantApp, id: string) =>
  app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", id);
const pausesOf = async (app: AnyTenantApp, id: string) =>
  (
    await app.resolve(PausedExecutionRepository).findAllByTenantIdAndRootExecutionId("default", id)
  ).map((pause) => pause.status);

/** The older execution of the thread on the first deployment, its record `running` at its open pause; then the next one. */
async function left(clock?: VirtualClock) {
  const deploy = deployment(clock);
  const thread = clock === undefined ? THREAD : { ...THREAD, ...OWNER };
  const v1 = await deploy(MailV1Application);
  const older = await execute(v1, Start, { text: "a" }, thread);
  await execute(v1, Start, { text: "b" }, thread);
  expect(sharedPausedRun("thread-1")?.run.runId).not.toBe(older.executionId);
  const record = await recordOf(v1, older.executionId);
  if (record === undefined) throw new Error("no record");
  const isMarked = await v1
    .resolve(ExecutionRecordRepository)
    .completeIfStatus(record.id, ExecutionRecordStatus.Paused, runningOutcome([], usd(0)));
  expect(isMarked).toBe(true);
  // a deadline within the time the execution has as a whole
  if (clock !== undefined)
    await v1.setPauseTimeout({ pauseId: answerOf(older, YES).pauseId, timeout: hours(24) }, OWNER);
  await v1.close();
  observed.length = 0;
  return { deploy, older, id: older.executionId, v2: await deploy(MailV2Application) };
}

/** Until the execution ended: a deployment that starts recovers it in the background. */
const answered = (app: AnyTenantApp, id: string) =>
  vi.waitFor(async () => {
    expect((await recordOf(app, id))?.status).toBe("answered");
  });

beforeEach(() => {
  resetSharedDatabase();
  checkpoint.isBehind = false;
  sent.length = 0;
  observed.length = 0;
});

describe("#1925: a build that may not continue an execution without a stored paused run", () => {
  for (const call of ["resume", "enqueueResume"] as const)
    it(`app.${call}: refused before the answer is recorded; a compatible build takes it once`, async () => {
      const { deploy, older, id, v2 } = await left();

      const error: unknown = await v2[call](answerOf(older, YES)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ExecutionError.IncompatibleResume);
      expect(error).not.toHaveProperty("isAnswerRecorded");
      expect(await pausesOf(v2, id)).toEqual(["pending"]);
      expect(sent).toEqual([]);
      await v2.close();
      const v1 = await deploy(MailV1Application);
      await v1.resume(answerOf(older, YES));
      expect((await recordOf(v1, id))?.status).toBe("answered");
      expect(sent).toEqual(["boss@example.com"]);
      await v1.close();
    });

  it("app.resume, judged only under the lease: refused, told that the answer is kept; a compatible build finishes it once with that answer", async () => {
    const { deploy, older, id, v2 } = await left();
    checkpoint.isBehind = true;

    const error: unknown = await v2.resume(answerOf(older, YES)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(error).toMatchObject({ isAnswerRecorded: true, executionId: id });
    expect(String(error)).toContain("the answer is recorded: do not send it again");
    expect(channelRefusalOf(error, { answeredAt: new Date(), now: new Date() })).toEqual({
      reason: "closed",
      closedAs: "answered",
    });
    expect(observed.filter(({ hook }) => hook === "error")).toMatchObject([
      { state: { runId: id }, detail: { isAnswerRecorded: true } },
    ]);
    expect(await pausesOf(v2, id)).toEqual(["resolved"]);
    expect((await recordOf(v2, id))?.status).toBe("running");
    await expect(v2.resume(answerOf(older, YES))).rejects.toBeInstanceOf(PauseError.Closed);
    expect(sent).toEqual([]);
    await v2.close();

    const v1 = await deploy(MailV1Application);
    await answered(v1, id);
    expect(sent).toEqual(["boss@example.com"]);
    expect(await pausesOf(v1, id)).toEqual(["taken"]);
    await v1.close();
  });

  it("app.enqueueResume, the checkpoint behind: the answer waits; a compatible build finishes it once", async () => {
    const { deploy, older, id, v2 } = await left();
    checkpoint.isBehind = true;

    await v2.enqueueResume(answerOf(older, YES));
    await v2.close();

    expect(sent).toEqual([]);
    const v1 = await deploy(MailV1Application);
    expect(await pausesOf(v1, id)).not.toEqual(["pending"]);
    await answered(v1, id);
    expect(sent).toEqual(["boss@example.com"]);
    await v1.close();
  });

  it("the deadline: left alone by the incompatible build; a compatible one ends it once", async () => {
    const clock = new VirtualClock();
    const { deploy, older, id, v2 } = await left(clock);

    await clock.advance(hours(25));
    await passLive(clock, seconds(62));

    const [due] = await v2
      .resolve(PausedExecutionRepository)
      .findAllByTenantIdAndRootExecutionId("default", id);
    expect(due?.expiresAt?.getTime()).toBeLessThan(clock.now().getTime());
    expect(await pausesOf(v2, id)).toEqual(["pending"]);
    expect((await recordOf(v2, id))?.status).toBe("running");
    await v2.close();
    const v1 = await deploy(MailV1Application);
    await vi.waitFor(async () => {
      await clock.advance(seconds(5));
      expect(await pausesOf(v1, id)).toEqual(["cancelled"]);
      expect((await recordOf(v1, id))?.status).toBe("failed");
    });
    await expect(v1.resume(answerOf(older, YES), OWNER)).rejects.toBeInstanceOf(PauseError.Closed);
    expect(sent).toEqual([]);
    await v1.close();
  });
});
