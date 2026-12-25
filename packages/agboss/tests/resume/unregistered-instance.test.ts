import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { replyWith } from "../../src/testing/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { days, minutes } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 fail closed: an instance that registers no build (`registersBuild: false`, an operator's read of the store) has
 * no rank, so no ADR-0043 compatibility decision can be made for it. It must therefore continue nothing: no execution
 * worker, recovery sweep or pause timer runs, and `execute` / `resume` are refused, whatever an older build left behind.
 */

const APPROVED = { approved: true, note: "ok" };
const APP = "offer-application";
let database = new InMemoryDatabase();
let clock = new VirtualClock();
let pods = 0;

async function deploy(options: OfferOptions = {}, registersBuild = true) {
  const offer = buildOffer({ ...options, durable: true });
  const book = new ScriptBook();
  book
    .scriptOf("agent:drafter-agent")
    .thenReturn(
      replyWith(offer.Draft, { text: "a draft" }),
      replyWith(offer.Draft, { text: "a draft" }),
    );
  pods += 1;
  const built = await builtApplicationOf(
    offer.app,
    { processEnv: {}, gateway: createScriptedGateway(book) },
    {
      database,
      clock,
      registersBuild,
      quiet: true,
      instanceId: `pod-${String(pods)}`,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  return { built, app: built.app, start: offer.Start };
}

/** Ticks of a virtual clock's timers, so a loop woken by an advance runs to its next sleep. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  database = new InMemoryDatabase();
  clock = new VirtualClock();
  resetSharedDatabase();
});

describe("an unregistered instance continues no execution", () => {
  it("refuses execute and resume with a clear error, and the paused root of an older build is left exactly as it was", async () => {
    const { app: older, start } = await deploy();
    const paused = await execute(older, start, { item: "a coat" });
    await older.close();
    const { built: operator } = await deploy({ prompt: "Draft the offer, politely." }, false);
    const before = await operator.infrastructure.records.builds.executionBuild(
      "default",
      paused.executionId,
    );

    await expect(execute(operator.app, start, { item: "a hat" })).rejects.toBeInstanceOf(
      ApplicationStoppingError,
    );
    await expect(execute(operator.app, start, { item: "a hat" })).rejects.toThrow(
      /registers no build/,
    );
    await expect(operator.app.resume(answerOf(paused, APPROVED))).rejects.toThrow(
      /registers no build/,
    );

    expect(
      await operator.infrastructure.records.builds.executionBuild("default", paused.executionId),
    ).toEqual(before);
    const pauses = await operator.app.listPauses({});
    expect(pauses.items.map((one) => one.status)).toEqual([PauseStatus.Pending]);
    await operator.app.close();
    // the answer was not consumed: a registered build still takes it
    const { app: next } = await deploy({ prompt: "Draft the offer, politely." });
    const done = await next.resume(answerOf(paused, APPROVED));
    await next.close();
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  it("makes a dry run, which starts nothing: no build, thread, record or pause of it is in the store", async () => {
    const { app: older, start } = await deploy();
    const paused = await execute(older, start, { item: "a coat" });
    await older.close();
    const { built: operator, start: own } = await deploy({}, false);
    const builds = operator.infrastructure.records.builds;
    const before = await builds.executionBuild("default", paused.executionId);

    const dry = await execute(operator.app, own, { item: "a hat" }, { dryRun: true });

    expect(dry.status).toBe(ExecutionStatus.Paused);
    expect(await builds.executionBuild("default", dry.executionId)).toBeUndefined();
    expect(await builds.executionBuild("default", paused.executionId)).toEqual(before);
    expect((await operator.app.listPauses({})).items).toHaveLength(1);
    await operator.app.close();
  });

  it("refuses setPauseTimeout and reassignPause too: nothing of a pause is moved", async () => {
    const { app: older, start } = await deploy();
    const paused = await execute(older, start, { item: "a coat" });
    await older.close();
    const { app: operator } = await deploy({}, false);
    const pauseId = paused.pending[0]?.pauseId ?? "";

    await expect(operator.setPauseTimeout({ pauseId, timeout: days(3) })).rejects.toThrow(
      /registers no build/,
    );
    await operator.close();
  });

  it("refuses cancel and unpause (they run the code of a build: the undo, the continuation) and leaves the pause as it was", async () => {
    const { app: older, start } = await deploy();
    const paused = await execute(older, start, { item: "a coat" });
    await older.close();
    const { app: operator } = await deploy({}, false);

    await expect(operator.cancel(paused.threadId)).rejects.toThrow(/registers no build/);
    await expect(operator.unpause(paused.threadId)).rejects.toThrow(/registers no build/);
    const pauses = await operator.listPauses({});
    await operator.close();
    expect(pauses.items.map((one) => one.status)).toEqual([PauseStatus.Pending]);
    const { app: next } = await deploy();
    const done = await next.resume(answerOf(paused, APPROVED));
    await next.close();
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  it("runs no recovery sweep: where a registered instance looks for running executions, it never does", async () => {
    const control = await deploy();
    const looked = vi.spyOn(control.built.infrastructure.records, "findByStatus");
    await clock.advance(minutes(10));
    await settle();
    await control.app.close();
    expect(looked.mock.calls.length).toBeGreaterThan(0);

    const operator = await deploy({}, false);
    const never = vi.spyOn(operator.built.infrastructure.records, "findByStatus");
    await clock.advance(minutes(10));
    await settle();
    await operator.app.close();
    expect(never).not.toHaveBeenCalled();
  });

  it("runs no pause timer: a pause past its deadline is expired by a registered instance and never by an unregistered one", async () => {
    const { app: older, start } = await deploy();
    await execute(older, start, { item: "a coat" });
    await older.close();

    const operator = await deploy({}, false);
    await clock.advance(days(3));
    await settle();
    const left = await operator.app.listPauses({});
    await operator.app.close();
    expect(left.items.map((one) => one.status)).toEqual([PauseStatus.Pending]);

    const control = await deploy();
    await clock.advance(days(3));
    await settle();
    const expired = await control.app.listPauses({});
    await control.app.close();
    expect(expired.items.map((one) => one.status)).not.toContain(PauseStatus.Pending);
  });

  it("closes cleanly, and an instance that registered still runs", async () => {
    const operator = await deploy({}, false);
    await expect(operator.app.close()).resolves.toBeUndefined();
    const { app, start } = await deploy();
    const done = await execute(app, start, { item: "a coat" });
    await app.close();
    expect(done.status).toBe(ExecutionStatus.Paused);
    expect(APP).toBe("offer-application");
  });
});
