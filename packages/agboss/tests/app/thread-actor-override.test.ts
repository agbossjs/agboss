/**
 * #1624 AC2: an audited operator (`actor`) interrupts a thread whatever its owner is (`anyOwner`), named in the
 * status history under #1471's actor guard; `anyOwner` without an actor, or with an owner, is refused before any
 * store is touched.
 */
import { describe, expect } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { StopRequestState } from "../../src/app/interrupt-types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { DEFAULT_TENANT_ID } from "../../src/flow/context/tenant-context.js";
import { callTool, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { ModelScript } from "../../src/testing/index.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { execute } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  KeptCheckoutApplication,
  Probe,
  Start,
} from "./fixtures/run-context.workflow.js";

const test = testWith(KeptCheckoutApplication);
const OPERATOR = { id: "sre-oncall", orgId: "ops" };

/** A paused execution of the user `user-42` (the model is scripted by the caller): its output. */
const pausedOfUser = (app: TestApp) =>
  execute(app, Start, { text: "charge" }, { ownerId: "user-42" });

/** The model of the checkout: it probes the card, then asks to charge it (a business pause). */
const scripted = (mockModel: (agent: typeof Clerk) => ModelScript): void => {
  mockModel(Clerk).thenReturn(
    callTool(Probe, { text: "card" }),
    callTool(Charge, { text: "10 USD" }),
  );
};

describe("AC2: an operator interrupts a user-owned thread with actor + anyOwner", () => {
  test("AC2: stop with anyOwner and an actor halts the thread; the history names the actor, never the owner", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const paused = await pausedOfUser(app);

    const asked = await app.stop(paused.threadId, {
      actor: OPERATOR,
      anyOwner: true,
      reason: "runaway",
    });

    expect(asked).toEqual({ state: StopRequestState.Stopped });
    const [record] = await app
      .resolve(ExecutionRecordRepository)
      .lastTurns(DEFAULT_TENANT_ID, paused.threadId, 1);
    expect(record?.status).toBe("stopped");
    const row = (await app.getStatusHistory(paused.threadId)).find(
      (one) => one.trigger === StatusTrigger.Stop && one.toStatus === ThreadStatus.Stopping,
    );
    expect(row).toMatchObject({ actor: "sre-oncall", reason: "runaway" });
  });

  test("AC2: cancel with anyOwner and an actor cancels it, the actor kept", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const paused = await pausedOfUser(app);

    const cancelled = await app.cancel(paused.threadId, { actor: OPERATOR, anyOwner: true });

    expect(cancelled).toEqual({ cancelled: true, isUndoPending: false });
    const history = await app.getStatusHistory(paused.threadId);
    expect(history.find((one) => one.trigger === StatusTrigger.Cancel)).toMatchObject({
      actor: "sre-oncall",
    });
  });

  test("AC2: pause then unpause with anyOwner and an actor; both rows name the actor", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const paused = await pausedOfUser(app);

    await app.pause(paused.threadId, { actor: OPERATOR, anyOwner: true });
    const history = await app.getStatusHistory(paused.threadId);
    expect(history.find((one) => one.trigger === StatusTrigger.Pause)).toMatchObject({
      actor: "sre-oncall",
    });
    await app.unpause(paused.threadId, { actor: OPERATOR, anyOwner: true });
    expect(
      (await app.getStatusHistory(paused.threadId)).find(
        (one) => one.trigger === StatusTrigger.Unpause,
      ),
    ).toMatchObject({ actor: "sre-oncall" });
    expect(paused.status).toBe(ExecutionStatus.Paused);
  });

  test("AC2: an actor alone does not pass the owner check", async ({ app, mockModel }) => {
    scripted(mockModel);
    const paused = await pausedOfUser(app);

    await expect(app.stop(paused.threadId, { actor: OPERATOR })).rejects.toBeInstanceOf(
      ExecutionError.ThreadOwnerMismatch,
    );
  });

  test("AC2: anyOwner without an actor is refused before the thread is read", async ({ app }) => {
    await expect(app.stop("no-such-thread", { anyOwner: true })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
    await expect(app.cancel("no-such-thread", { anyOwner: true })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
    await expect(app.pause("no-such-thread", { anyOwner: true })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
    await expect(app.unpause("no-such-thread", { anyOwner: true })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
  });

  test("AC2: anyOwner with an ownerId is refused; a blank or non-key actor id is refused", async ({
    app,
  }) => {
    await expect(
      app.stop("t", { anyOwner: true, actor: OPERATOR, ownerId: "user-42" }),
    ).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
    await expect(app.stop("t", { actor: { id: " " }, anyOwner: true })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
    await expect(app.stop("t", { actor: { id: "a\nb" } })).rejects.toBeInstanceOf(
      ValidationError.DtoInvalid,
    );
  });

  test("AC2: anyOwner still needs the thread to exist in the tenant", async ({ app }) => {
    await expect(
      app.stop("no-such-thread", { actor: OPERATOR, anyOwner: true }),
    ).rejects.toBeInstanceOf(ExecutionError.UnknownThread);
  });

  test("AC2: the actor is anonymised by eraseData({ actorId }) in the status history", async ({
    app,
    mockModel,
  }) => {
    scripted(mockModel);
    const paused = await pausedOfUser(app);
    await app.stop(paused.threadId, { actor: OPERATOR, anyOwner: true });

    const report = await app.eraseData({ actorId: OPERATOR.id });

    const rows = await app.getStatusHistory(paused.threadId);
    expect(rows.map((row) => row.actor)).not.toContain(OPERATOR.id);
    expect(rows.find((one) => one.trigger === StatusTrigger.Stop)?.actor).toBe(
      report.selector.actorPseudonym,
    );
  });
});
