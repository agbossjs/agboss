/**
 * #1571 end to end, through the application: a node whose two required inputs have no value (the checkpoint a deployment
 * left lacks them) asks a person for both in one pause — `app.resume` answers it and the payer reads the values; the
 * channel's poll answers it the same way; an expired ask holds the tree, and a lift asks again (a new epoch), also when
 * the ask expired while the tree was held for another reason; a holder past its lease asks nobody.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { HOLD_MISSING_INPUT_PRODUCER } from "../../src/channels/hold-targets.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionStatus,
  HoldMissingInputTask,
  PauseStatus,
} from "../../src/index.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-notices.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  AskE2eApplication,
  AskE2eStart,
  asked,
  resetAsked,
} from "./fixtures/missing-input-ask.fixture.js";

const file = sqliteFilePerTest();
const test = testWith(AskE2eApplication, { storage: "listed" });

beforeEach(resetAsked);

const ORDER = { orderId: "o-1", amount: 7 };
const NOTE = { note: "asked of the desk" };
const ANSWER = { order: ORDER, note: NOTE };
const BY_DESK = { actor: { id: "desk-lead" } };
/** The history row a framework hold writes with it (`framework-hold.ts`). */
const HELD = {
  tenantId: "default",
  threadId: "ask-1",
  toStatus: ThreadStatus.Held,
  trigger: StatusTrigger.Hold,
  reason: HoldReason.RestoredValueInvalid,
};

/** The checkpoint of the gate's rest as a deployment that never produced the order and the note left it. */
function withoutOrderAndNote(rootExecutionId: string): void {
  const database = new DatabaseSync(file.path);
  try {
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(rootExecutionId) as { id: number; checkpoint: Uint8Array }[];
    for (const row of rows) {
      const parsed = JSON.parse(Buffer.from(row.checkpoint).toString("utf8")) as {
        channel_values?: { scope?: Record<string, unknown> };
      };
      const scope = parsed.channel_values?.scope;
      if (scope !== undefined) {
        Reflect.deleteProperty(scope, "AskOrderDto");
        Reflect.deleteProperty(scope, "AskNoteDto");
      }
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), row.id);
    }
  } finally {
    database.close();
  }
}

/** Runs to the gate, damages its checkpoint, answers the gate on a restarted instance: the payer asks. */
async function askedAtPayer(app: TestApp, recoverApp: () => Promise<TestApp>) {
  const atGate = await execute(app, AskE2eStart, { orderId: "o-1" }, { threadId: "ask-1" });
  expect(atGate.status).toBe(ExecutionStatus.Paused);
  withoutOrderAndNote(atGate.executionId);
  const restarted = await recoverApp();
  const atAsk = await restarted.resume(answerOf(atGate, { approved: true }));
  return { restarted, atAsk, executionId: atGate.executionId };
}

/** The one value a lookup found: a test fails here, not on a later `undefined`. */
function found<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("not found");
  return value;
}

const pausesOf = (app: TestApp, rootExecutionId: string) =>
  app
    .resolve(PausedExecutionRepository)
    .findAllByTenantIdAndRootExecutionId("default", rootExecutionId);

const askPausesOf = async (app: TestApp, rootExecutionId: string) =>
  (await pausesOf(app, rootExecutionId)).filter((pause) =>
    pause.stepKey.includes(":missing-input"),
  );

describe("#1571 HIGH 1: two missing inputs, one pause, answered through app.resume", () => {
  test("the payer's visit asks once for both; app.resume answers it; the payer reads the values and the run finishes", async ({
    app,
    recoverApp,
  }) => {
    const { restarted, atAsk, executionId } = await askedAtPayer(app, recoverApp);

    expect(atAsk.status).toBe(ExecutionStatus.Paused);
    expect(asked.sent).toHaveLength(1);
    expect(asked.sent[0]?.input).toMatchObject({
      node: "ask-e2e-pay-action",
      fields: ["order", "note"],
      expected: [
        { field: "order", slot: "AskOrderDto", dtoName: "AskOrderDto" },
        { field: "note", slot: "AskNoteDto", dtoName: "AskNoteDto" },
      ],
    });
    const [ask, ...others] = await askPausesOf(restarted, executionId);
    expect(others).toEqual([]);

    const done = await restarted.resume({ pauseId: ask?.pauseId ?? "", decision: ANSWER }, BY_DESK);

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.sent).toHaveLength(1);
    expect(asked.paid).toEqual([{ order: ORDER, note: NOTE, decision: { approved: true } }]);
    // the payer writes nothing: the receipt after it reads the supplied values from the scope the visit kept
    expect(done.output).toEqual({ status: "o-1: asked of the desk" });
    expect((await askPausesOf(restarted, executionId))[0]?.status).toBe(PauseStatus.Taken);
  });

  test("an answer that misses a field or does not fit is refused and the pause stays pending", async ({
    app,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    const [ask] = await askPausesOf(restarted, executionId);
    const pauseId = ask?.pauseId ?? "";

    await expect(
      restarted.resume({ pauseId, decision: { order: ORDER } }, BY_DESK),
    ).rejects.toThrow(/note: is missing/);
    await expect(
      restarted.resume(
        { pauseId, decision: { ...ANSWER, order: { orderId: "o-1", amount: -1 } } },
        BY_DESK,
      ),
    ).rejects.toThrow(/order\.amount/);
    await expect(
      restarted.resume({ pauseId, decision: { ...ANSWER, extra: {} } }, BY_DESK),
    ).rejects.toThrow(/extra: is no missing field/);

    expect((await askPausesOf(restarted, executionId))[0]?.status).toBe(PauseStatus.Pending);
    expect(asked.paid).toEqual([]);
  });
});

describe("#1571: the channel's poll answers the ask", () => {
  test("a poll that decides goes on with the values: the payer reads them once", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    asked.pollOutcome = () => ChannelOutcome.decided(ANSWER);

    await restarted.ready();
    await clock.advance(span(minutes(2), seconds(10)));
    await until(() => asked.paid.length === 1);

    expect(asked.paid).toEqual([{ order: ORDER, note: NOTE, decision: { approved: true } }]);
    const [ask] = await askPausesOf(restarted, executionId);
    expect(ask?.resolution).toBe(PauseResolution.DecidedOnPoll);
    expect(asked.sent).toHaveLength(1);
  });
});

describe("#1571 MEDIUM 3: an ask that closed unanswered, then a lift", () => {
  test("expired: the tree is held; the operator's lift asks again under a new key, and its answer finishes the run", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    await restarted.ready();

    await clock.advance(minutes(31));
    await clock.advance(SWEEP_EVERY);
    const tree = { tenantId: "default", rootExecutionId: executionId };
    const leases = restarted.resolve(ExecutionLeaseRepository);
    await until(async () => (await leases.pauseOf(tree)).hold !== undefined);
    expect((await leases.pauseOf(tree)).hold?.reason).toBe(HoldReason.RequiredInputMissing);
    const expired = found((await askPausesOf(restarted, executionId))[0]);
    expect(expired.resolution).toBe(PauseResolution.Expired);
    expect(asked.sent).toHaveLength(1);

    expect(await restarted.liftHold({ executionId })).toMatchObject({ changed: 1 });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
    expect(asked.sent).toHaveLength(2);

    const asks = await askPausesOf(restarted, executionId);
    expect(asks).toHaveLength(2);
    const fresh = found(asks.find((one) => one.status === PauseStatus.Pending));
    expect(fresh.stepKey).toBe(`${expired.stepKey}@1`);
    expect(asked.sent[1]?.pauseId).toBe(fresh.pauseId);
    // the old pause is kept as it expired: a late answer to it is refused as for any closed pause, never applied
    await expect(
      restarted.resume({ pauseId: expired.pauseId, decision: ANSWER }, BY_DESK),
    ).rejects.toBeInstanceOf(PauseError.Closed);
    expect(
      (await askPausesOf(restarted, executionId)).find((one) => one.pauseId === expired.pauseId),
    ).toMatchObject({ status: PauseStatus.Cancelled, resolution: PauseResolution.Expired });
    expect(asked.paid).toEqual([]);
    const done = await restarted.resume({ pauseId: fresh.pauseId, decision: ANSWER }, BY_DESK);
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toHaveLength(1);
  });

  test("MEDIUM 1: the history pruned between two lifts — the second lift still asks again, under the next key", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    await restarted.ready();
    const tree = { tenantId: "default", rootExecutionId: executionId };
    const leases = restarted.resolve(ExecutionLeaseRepository);
    const expiredAndHeld = async () => {
      await clock.advance(minutes(31));
      await clock.advance(SWEEP_EVERY);
      await until(async () => (await leases.pauseOf(tree)).hold !== undefined);
    };
    const liftedAndSwept = async () => {
      expect(await restarted.liftHold({ executionId })).toMatchObject({ changed: 1 });
      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
    };
    await expiredAndHeld();
    await liftedAndSwept();
    expect(asked.sent).toHaveLength(2);

    // a retention prunes the thread's history: the first hold and lift are gone
    await restarted.resolve(ExecutionRecordRepository).forgetStatusHistory("default", "ask-1");
    await expiredAndHeld();
    await liftedAndSwept();

    expect(asked.sent).toHaveLength(3);
    const keys = (await askPausesOf(restarted, executionId)).map((one) => one.stepKey);
    expect(keys.map((key) => key.slice(key.indexOf(":missing-input")))).toEqual([
      ":missing-input",
      ":missing-input@1",
      ":missing-input@2",
    ]);
    const fresh = found(
      (await askPausesOf(restarted, executionId)).find((one) => one.status === PauseStatus.Pending),
    );
    const done = await restarted.resume({ pauseId: fresh.pauseId, decision: ANSWER }, BY_DESK);
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  test("held for another reason while the ask waits: its deadline does not run out meanwhile, the lift keeps the same ask", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    await restarted.ready();
    const tree = { tenantId: "default", rootExecutionId: executionId };
    await restarted
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(tree, { reason: HoldReason.RestoredValueInvalid }, HELD);

    await clock.advance(minutes(31));
    for (let sweep = 0; sweep < 2; sweep += 1) await clock.advance(SWEEP_EVERY);
    const [waiting] = await askPausesOf(restarted, executionId);
    expect(waiting?.status).toBe(PauseStatus.Pending);

    expect(await restarted.liftHold({ executionId })).toMatchObject({ changed: 1 });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    const [same, ...none] = await askPausesOf(restarted, executionId);
    expect(none).toEqual([]);
    expect(same?.status).toBe(PauseStatus.Pending);
    // the time held is not counted: the deadline moved past the lift
    expect(same?.expiresAt?.getTime()).toBeGreaterThan(clock.now().getTime());
    expect(asked.sent).toHaveLength(1);
    const done = await restarted.resume(
      { pauseId: same?.pauseId ?? "", decision: ANSWER },
      BY_DESK,
    );
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  test("the ask's timer fires while the tree is held for another reason: the lift asks again", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    await restarted.ready();
    const tree = { tenantId: "default", rootExecutionId: executionId };
    await restarted
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(tree, { reason: HoldReason.RestoredValueInvalid }, HELD);
    const [first] = await askPausesOf(restarted, executionId);
    // the expiry's worker closes the ask while the tree is held (its own look raced the hold)
    await clock.advance(minutes(31));
    const store = restarted.resolve(PausedExecutionRepository);
    expect(
      await store.expireByTenantIdAndPauseId(
        "default",
        first?.pauseId ?? "",
        {},
        clock.now(),
        NO_RECIPIENTS,
      ),
    ).toBeDefined();
    // the operator lifts later: a lift is read against the ask's close
    await clock.advance(seconds(1));

    expect(await restarted.liftHold({ executionId })).toMatchObject({ changed: 1 });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect(asked.sent).toHaveLength(2);
    const pending = (await askPausesOf(restarted, executionId)).filter(
      (one) => one.status === PauseStatus.Pending,
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.stepKey).toBe(`${first?.stepKey ?? ""}@1`);
    const done = await restarted.resume(
      { pauseId: pending[0]?.pauseId ?? "", decision: ANSWER },
      BY_DESK,
    );
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toHaveLength(1);
  });
});

describe("#1571 LOW 5: what a supplied value is", () => {
  test("a value read from the ask is made by HoldMissingInputTask at the payer's node and visit", async ({
    app,
    recoverApp,
  }) => {
    const { restarted, executionId } = await askedAtPayer(app, recoverApp);
    const [ask] = await askPausesOf(restarted, executionId);

    const done = await restarted.resume({ pauseId: ask?.pauseId ?? "", decision: ANSWER }, BY_DESK);

    expect(done.status).toBe(ExecutionStatus.Finished);
    const [meta] = asked.orderMetadata;
    expect(meta?.createdBy).toBe(HoldMissingInputTask);
    expect(meta?.valueId).toBe(`${HOLD_MISSING_INPUT_PRODUCER}@ask-e2e-pay-action:1/AskOrderDto`);
    expect(meta?.visitNumber).toBe(1);
  });
});
