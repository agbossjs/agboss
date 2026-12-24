import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
/**
 * #1471 (ADR-0037) — `app.eraseData` on the in-memory stores: an owner's, a thread's and a tenant's data erased
 * behind the cancel fence, the others' untouched, the trees marked erased for good, new starts refused while a
 * request runs, the report said once, an unknown owner a report of zeros.
 */
import { beforeEach, describe, expect } from "vitest";
import { EraseStatus, type EraseSelection } from "../../src/app/erase-types.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { replyWith } from "../../src/testing/index.js";
import { hours, seconds } from "../../src/units/index.js";
import {
  AnswerDto,
  ApplicationsApplication,
  Ask,
  Clerk,
  resetEvents,
} from "./fixtures/run-events.workflow.js";
import { erasedOn } from "../helpers/erased.js";

const test = testWith(ApplicationsApplication);

beforeEach(resetEvents);

const OrderWorkflowStart = Ask;

const turnsOf = (app: TestApp, thread: string) =>
  app.resolve(ExecutionRecordRepository).lastTurns("default", thread, 5);

describe("#1471: app.eraseData", () => {
  test("an owner's erasure erases what the owner's key selects and nothing of another owner", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      replyWith(AnswerDto, { text: "ok" }),
      replyWith(AnswerDto, { text: "ok" }),
    );
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
    await execute(app, OrderWorkflowStart, { text: "b" }, { threadId: "t-2", ownerId: "u-2" });

    const report = await erasedOn(app, { ownerId: "u-1" });

    expect(report.status).toBe(EraseStatus.Completed);
    expect(report.trees.total).toBe(1);
    expect(report.selector).toStrictEqual({ tenantId: "default", ownerId: "u-1" });
    expect(await turnsOf(app, "t-1")).toStrictEqual([]);
    expect((await turnsOf(app, "t-2")).length).toBe(1);
  });

  test("answers in an application's own test once its clock has moved past the wait", async ({
    app,
    clock,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(replyWith(AnswerDto, { text: "ok" }));
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });

    const erasing = app.eraseData({ ownerId: "u-1" });
    await clock.advance(seconds(31));

    expect((await erasing).status).toBe(EraseStatus.Completed);
  });

  test("an owner's report names what an owner does not select", async ({ app, mockModel }) => {
    mockModel(Clerk).thenReturn(replyWith(AnswerDto, { text: "ok" }));
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
    const report = await erasedOn(app, { ownerId: "u-1" });
    expect(report.notices.join(" ")).toContain("actor selector");
    expect(report.outOfReach.gitEvalCases.erasedExecutionCount).toBe(1);
    expect(report.outOfReach.gitEvalCases.sampleThreadIds).toStrictEqual(["t-1"]);
  });

  test("#1626 G3: an owner named with an actor is refused, not an actor request that drops the owner", async ({
    app,
  }) => {
    const both = JSON.parse('{"ownerId":"u-1","actorId":"a-1"}') as EraseSelection;
    for (const dryRun of [true, false])
      await expect(app.eraseData(both, { dryRun })).rejects.toThrow("they are three selectors");
    await expect(app.eraseData({ ownerId: "u-1" }, { anonymiseOrgId: true })).rejects.toThrow(
      "name an actorId",
    );
  });

  test("an owner nobody knows is a report of zeros, not an error", async ({ app, mockModel }) => {
    const report = await erasedOn(app, { ownerId: "nobody" });
    expect(report.status).toBe(EraseStatus.Completed);
    expect(report.trees.total).toBe(0);
  });

  test("a thread's erasure leaves the owner's other threads", async ({ app, mockModel }) => {
    mockModel(Clerk).thenReturn(
      replyWith(AnswerDto, { text: "ok" }),
      replyWith(AnswerDto, { text: "ok" }),
    );
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
    await execute(app, OrderWorkflowStart, { text: "b" }, { threadId: "t-2", ownerId: "u-1" });
    await erasedOn(app, { threadId: "t-1" });
    expect(await turnsOf(app, "t-1")).toStrictEqual([]);
    expect((await turnsOf(app, "t-2")).length).toBe(1);
  });

  test("a tenant's erasure erases every thread, and the trees stay marked erased", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      replyWith(AnswerDto, { text: "ok" }),
      replyWith(AnswerDto, { text: "ok" }),
    );
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
    await execute(app, OrderWorkflowStart, { text: "b" }, { threadId: "t-2", ownerId: "u-2" });
    await erasedOn(app, {});
    expect(await turnsOf(app, "t-1")).toStrictEqual([]);
    expect(await turnsOf(app, "t-2")).toStrictEqual([]);
    const trees = await app
      .resolve(ExecutionLeaseRepository)
      .treesOfScope({ kind: "tenant" as never, tenantId: "default" }, { limit: 10 });
    expect(trees.items.every((tree) => tree.isErased)).toBe(true);
  });

  test("a dry run changes nothing and opens no block", async ({ app, mockModel }) => {
    mockModel(Clerk).thenReturn(
      replyWith(AnswerDto, { text: "ok" }),
      replyWith(AnswerDto, { text: "ok" }),
    );
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
    const report = await erasedOn(app, { ownerId: "u-1" }, { dryRun: true });
    expect(report.status).toBe(EraseStatus.DryRun);
    expect(report.trees.total).toBe(1);
    expect((await turnsOf(app, "t-1")).length).toBe(1);
    await execute(app, OrderWorkflowStart, { text: "b" }, { threadId: "t-1", ownerId: "u-1" });
  });

  test("a start of an erased owner is refused while its request is unfinished", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(replyWith(AnswerDto, { text: "ok" }));
    await app.ready();
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.openErasure({
      jobId: "stuck",
      selector: { kind: "owner" as never, tenantId: "default", ownerId: "u-1" },
      options: "{}",
    });
    await expect(
      execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
    expect(
      (await execute(app, OrderWorkflowStart, { text: "b" }, { threadId: "t-2", ownerId: "u-2" }))
        .status,
    ).toBeDefined();
  });
  test("a request still blocked is called off, reported, and the start it blocked goes through", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(replyWith(AnswerDto, { text: "ok" }));
    await app.ready();
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.openErasure({
      jobId: "mistaken",
      selector: { kind: "owner" as never, tenantId: "default", ownerId: "u-1" },
      options: "{}",
    });
    // another instance's runner holds it (the recovery sweep leaves a held job alone)
    await leases.claimErasure("mistaken", hours(1));
    const status = await app.erasureStatus("mistaken");
    expect(status?.status).toBe(EraseStatus.Running);

    const report = await app.cancelErasure("mistaken");
    expect(report.status).toBe(EraseStatus.Cancelled);
    expect((await app.erasureStatus("mistaken"))?.status).toBe(EraseStatus.Cancelled);
    await execute(app, OrderWorkflowStart, { text: "a" }, { threadId: "t-1", ownerId: "u-1" });
  });

  test("a completed request is not called off, and an unknown id is refused", async ({ app }) => {
    const done = await erasedOn(app, { ownerId: "u-9" });
    await expect(app.cancelErasure(done.jobId)).rejects.toMatchObject({
      code: "erasure.cannot-cancel",
    });
    await expect(app.cancelErasure("nobody")).rejects.toMatchObject({
      code: "erasure.unknown-job",
    });
    expect((await app.erasureStatus(done.jobId))?.status).toBe(EraseStatus.Completed);
    expect(await app.erasureStatus("nobody")).toBeUndefined();
  });
});
