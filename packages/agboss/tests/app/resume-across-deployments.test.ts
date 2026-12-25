import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { beforeEach, describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import {
  asked,
  MailV1Application,
  MailV1MemoryPausesApplication,
  MailV2Application,
  MailV2MigratingApplication,
  observed,
  SendEmail,
  sent,
  Start,
} from "./fixtures/mail.workflow.js";
import { execute, answerOf } from "../helpers/flow.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { resetSharedDatabase, sharedPausedRun } from "../helpers/shared-infrastructure.js";
import { logged, resetLogged } from "../helpers/log.js";
import { AGBossError, ApplicationStoppingError } from "../../src/index.js";
import { seconds } from "../../src/units/index.js";
import {
  holds,
  MailHold,
  MailParentStart,
  MailParentV1Application,
  MailParentV2Application,
} from "./fixtures/mail-child.workflow.js";

const approve = { approved: true };

/** One deployment: scripted models; its infrastructure is the shared database it lists. */
const deploymentOf = (book: ScriptBook) => ({
  processEnv: {},
  gateway: createScriptedGateway(book),
});

function scripted(): ScriptBook {
  const book = new ScriptBook();
  book
    .scriptOf("agent:mailer-agent")
    .thenReturn(callTool(SendEmail, { to: "boss@example.com" }), replyWith("Sent."));
  return book;
}

/** Pauses a run on the first deployment, then builds `next` over the same database. */
async function pauseThenDeploy(next: Class) {
  const book = scripted();
  const v1 = await createTestAppWith(MailV1Application, deploymentOf(book));
  const paused = await execute(v1, Start, { text: "Email the boss" });
  await v1.close();
  return { paused, next: await createTestAppWith(next, deploymentOf(book)), book };
}

beforeEach(() => {
  resetSharedDatabase();
  resetLogged();
  holds.length = 0;
  sent.length = 0;
  asked.length = 0;
  observed.length = 0;
});

describe("#201 AC1: a run paused under another workflow version is not resumed blindly", () => {
  it("resuming on a deployment with another config hash fails with ExecutionError.IncompatibleResume naming both versions", async () => {
    const { paused, next } = await pauseThenDeploy(MailV2Application);

    const resumed = next.resume(answerOf(paused, approve));

    expect(paused.status).toBe(ExecutionStatus.Paused);
    await expect(resumed).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    await expect(resumed).rejects.toMatchObject({
      code: "execution.incompatible-resume",
      threadId: paused.threadId,
      paused: { workflowVersion: "1.0.0" },
      current: { workflowVersion: "2.0.0" },
    });
    await expect(resumed).rejects.toThrow(/paused under 1\.0\.0 .* this app runs 2\.0\.0/);
    expect(sent).toEqual([]);
  });

  it("a rejected resume leaves the run paused: a deployment that accepts it continues it", async () => {
    const { paused, next, book } = await pauseThenDeploy(MailV2Application);
    await expect(next.resume(answerOf(paused, approve))).rejects.toThrow(
      ExecutionError.IncompatibleResume,
    );
    await next.close();

    const migrating = await createTestAppWith(MailV2MigratingApplication, deploymentOf(book));
    const done = await migrating.resume(answerOf(paused, approve));

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(done.output).toEqual({ text: "Sent." });
    expect(sent).toEqual(["boss@example.com"]);
  });

  it("with onIncompatibleResume returning 'resume' the run continues on the new graph", async () => {
    const { paused, next } = await pauseThenDeploy(MailV2MigratingApplication);

    const done = await next.resume(answerOf(paused, approve));

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(done.output).toEqual({ text: "Sent." });
    expect(sent).toEqual(["boss@example.com"]);
    // the answer asks it, and so may a look of the timers that meets the pause first (#1465): always about this run
    expect(asked.length).toBeGreaterThan(0);
    for (const one of asked)
      expect(one).toMatchObject({
        threadId: paused.threadId,
        paused: { workflowVersion: "1.0.0" },
        current: { workflowVersion: "2.0.0" },
      });
    expect(asked[0]?.paused.configHash).not.toBe(asked[0]?.current.configHash);
  });

  it("the same deployment restarted resumes without asking the policy", async () => {
    const { paused, next } = await pauseThenDeploy(MailV1Application);

    const done = await next.resume(answerOf(paused, approve));

    expect(done.output).toEqual({ text: "Sent." });
    expect(asked).toEqual([]);
  });
});

describe("#201 AC2: paused runs survive an app restart with durable stores", () => {
  /** A restart: the app instance goes, the database it lists stays. */
  async function restartOn(application: Class) {
    const book = scripted();
    const app = await createTestAppWith(application, deploymentOf(book));
    const paused = await execute(app, Start, { text: "Email the boss" });
    await app.close();
    return { paused, restarted: await createTestAppWith(application, deploymentOf(book)) };
  }

  it("a run paused before the restart is resumed by the new instance from the durable repository", async () => {
    const { paused, restarted } = await restartOn(MailV1Application);
    const record = sharedPausedRun(paused.threadId);

    const done = await restarted.resume(answerOf(paused, approve));

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(record).toMatchObject({
      workflowVersion: "1.0.0",
      run: { status: ExecutionStatus.Paused, budgetUsd: 100 }, // the test execution budget
    });
    expect(sharedPausedRun(paused.threadId)).toBeUndefined();
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(done.output).toEqual({ text: "Sent." });
    expect(sent).toEqual(["boss@example.com"]);
  });

  it("with the built-in in-memory repository the restarted app does not know the paused run", async () => {
    const { paused, restarted } = await restartOn(MailV1MemoryPausesApplication);

    await expect(restarted.resume(answerOf(paused, approve))).rejects.toBeInstanceOf(
      PauseError.UnknownPause,
    );
  });
});

describe("#1889: an execution without a stored paused run, for a newer one waits on its thread", () => {
  it("is refused by a deployment that may not continue it, its question still open; a policy resumes it", async () => {
    const book = new ScriptBook();
    const ask = callTool(SendEmail, { to: "boss@example.com" });
    book.scriptOf("agent:mailer-agent").thenReturn(ask, ask, replyWith("Sent."));
    const v1 = await createTestAppWith(MailV1Application, deploymentOf(book));
    const older = await execute(v1, Start, { text: "Email the boss" }, { threadId: "thread-1" });
    await execute(v1, Start, { text: "Email the boss again" }, { threadId: "thread-1" });
    await v1.close();
    const next = await createTestAppWith(MailV2Application, deploymentOf(book));

    const refused = next.resume(answerOf(older, approve));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(sent).toEqual([]);
    await next.close();
    const migrating = await createTestAppWith(MailV2MigratingApplication, deploymentOf(book));
    const done = await migrating.resume(answerOf(older, approve));
    expect(done).toMatchObject({ status: "finished", executionId: older.executionId });
    expect(sent).toEqual(["boss@example.com"]);
    await migrating.close();
  });
});

describe("#246 AC3: an incompatible resume is the paused run's onError; the run stays paused", () => {
  it("onError(ExecutionError.IncompatibleResume) with the paused run's id and thread, then a policy resumes it", async () => {
    const { paused, next, book } = await pauseThenDeploy(MailV2Application);
    observed.length = 0;

    const refused = next.resume(answerOf(paused, approve));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect(observed).toEqual([
      {
        hook: "error",
        state: { runId: paused.executionId, threadId: paused.threadId },
        detail: await refused.catch((error: unknown) => error),
      },
    ]);
    await next.close();

    const migrating = await createTestAppWith(MailV2MigratingApplication, deploymentOf(book));
    const done = await migrating.resume(answerOf(paused, approve));

    expect(done).toMatchObject({
      status: ExecutionStatus.Finished,
      executionId: paused.executionId,
      threadId: paused.threadId,
    });
    expect(sent).toEqual(["boss@example.com"]);
    expect(observed.map((event) => event.hook)).toEqual(["error"]);
  });
});

describe("#336 AC2 with #1465: a child workflow's prompt change strands nobody", () => {
  /** Pauses a run inside the child on the first deployment, then builds `next` over the database. */
  async function pauseInChildThenDeploy(next: Class) {
    const book = scripted();
    const v1 = await createTestAppWith(MailParentV1Application, deploymentOf(book));
    const paused = await execute(v1, MailParentStart, { text: "Email the boss" });
    await v1.close();
    return { paused, next: await createTestAppWith(next, deploymentOf(book)) };
  }

  it("a child's prompt change keeps the snapshot: the paused child continues on the new deployment, no policy asked", async () => {
    const { paused, next } = await pauseInChildThenDeploy(MailParentV2Application);

    const done = await next.resume(answerOf(paused, approve));

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(paused.pending[0]?.childExecutionId).toBeDefined();
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(done.output).toEqual({ text: "Sent." });
    expect(sent).toEqual(["boss@example.com"]);
    expect(asked).toEqual([]);
    await next.close();
  });

  it("the same deployment restarted resumes inside the child without asking the policy", async () => {
    const { paused, next } = await pauseInChildThenDeploy(MailParentV1Application);

    const done = await next.resume(answerOf(paused, approve));

    expect(done.output).toEqual({ text: "Sent." });
    expect(sent).toEqual(["boss@example.com"]);
    expect(asked).toEqual([]);
    await next.close();
  });

  it("recovery of a running root whose child's prompt changed continues it on the new deployment", async () => {
    const book = new ScriptBook();
    book
      .scriptOf("agent:mailer-agent")
      .thenReturn(callTool(MailHold, { text: "a moment" }), replyWith("Held."), replyWith("Held."));
    const v1 = await createTestAppWith(MailParentV1Application, deploymentOf(book));
    const running = execute(v1, MailParentStart, { text: "Wait" });
    await until(() => holds.length === 1);
    // the stop interrupts it inside the child: its record stays running
    await v1.close({ timeout: seconds(0) });
    await expect(running).rejects.toBeInstanceOf(ApplicationStoppingError);

    const v2 = await createTestAppWith(MailParentV2Application, deploymentOf(book));
    await until(() => holds.length === 2);
    await v2.close();

    expect(holds).toHaveLength(2);
    expect(logged.some((entry) => entry.code === "recovery.incompatible")).toBe(false);
  });
});

/** Until `condition` holds, a turn of the event loop at a time (a recovery runs in the background). */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 5000 && !condition(); turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  expect(condition()).toBe(true);
}
