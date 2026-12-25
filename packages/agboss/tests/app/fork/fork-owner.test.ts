/**
 * #1621, security — a fork reads the state of somebody's thread, so the caller's `ownerId` is checked as `execute`,
 * `resume` and `cancel` check it, before the checkpoint, the files or the thread's turns are read; an operator goes around
 * it only by name (`actor` with `anyOwner`), and the audit log says who did. The owner a record or a store names is never the
 * authority of the call, and the thread id of a handed-in record decides no owner.
 */
import { ActorKeyring } from "../../../src/infrastructure/actor-keys.js";
import { beforeEach, describe, expect, vi } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ValidationError } from "../../../src/index.js";
import { ExecutionRecordRepository } from "../../../src/index.js";
import { ExecutionAuditEventKind } from "../../../src/infrastructure/execution-audit-log.repository.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import {
  sealOfRecord,
  type ExportedExecutionRecord,
} from "../../../src/infrastructure/record-seal.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { erasedOn } from "../../helpers/erased.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnswerOrderAgent,
  ForkAnswerDto,
  ForkOrderApplication,
  ForkOrderStart,
  PLAIN_ORDER,
  pauseIds,
  resetDid,
} from "./fork-order.fixture.js";
import { SCOPE } from "./fork-loop-run.js";

sqliteFilePerTest();
const test = testWith(ForkOrderApplication, { storage: "listed" });
const APPROVED = {
  pausePolicy: { answers: { "approve-order-external-task": { approved: true } } },
} as const;
const FROM = { fromStep: "approve-order-external-task", dryRun: APPROVED } as const;
const LIVE = {
  dryRun: false,
  acknowledgeNonIdempotentEffects: ["answer-order-agent.fork-note-tool"],
} as const;
const OPERATOR = { actor: { id: "operator-1" }, anyOwner: true } as const;

beforeEach(resetDid);

const pausedOf = ({ app }: Pick<WorkflowFixtures, "app">, ownerId?: string) =>
  execute(app, ForkOrderStart, PLAIN_ORDER, ownerId === undefined ? {} : { ownerId });

/** The same execution, answered and finished. */
async function finishedOf(fixtures: Pick<WorkflowFixtures, "app" | "mockModel">, ownerId?: string) {
  fixtures
    .mockModel(AnswerOrderAgent)
    .thenReturnAlways(replyWith(ForkAnswerDto, { text: "source" }));
  const paused = await pausedOf(fixtures, ownerId);
  await fixtures.app.resume(
    { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
    { actor: { id: "manager" } },
  );
  return paused;
}

/** The record under the application's seal, as an export has it. */
const sealed = (record: ExecutionHistoryRecord, ownerId?: string): ExportedExecutionRecord => ({
  ...record,
  seal: sealOfRecord(record, TEST_PSEUDONYM_KEY, { ...SCOPE, ownerId }),
});

const recordOf = async (
  { app }: Pick<WorkflowFixtures, "app">,
  executionId: string,
): Promise<ExecutionHistoryRecord> => {
  const record = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", executionId);
  if (record === undefined) throw new Error("no record");
  return record;
};

describe("#1621 security: whose thread a fork reads", () => {
  for (const [what, callers] of [
    ["of an owner", { source: "ann", others: [undefined, "bob"] }],
    ["of nobody", { source: undefined, others: ["bob"] }],
  ] as const)
    test(`a paused execution ${what} is forked by its owner only; a refused call reads no checkpoint, file or turn`, async ({
      app,
      mockModel,
    }) => {
      mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
      const { executionId } = await pausedOf({ app }, callers.source);
      const turns = app.resolve(ExecutionRecordRepository);
      const read = vi.spyOn(turns, "lastTurns");
      const answers = vi.spyOn(turns, "findPauseAnswersByTenantIdAndRootExecutionId");

      for (const ownerId of callers.others)
        for (const surrogatePii of [true, false])
          await expect(
            app.fork({ ...FROM, executionId, surrogatePii, ...(ownerId && { ownerId }) }),
          ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
      expect(read).not.toHaveBeenCalled();
      expect(answers).not.toHaveBeenCalled();

      const own = callers.source === undefined ? {} : { ownerId: callers.source };
      expect((await app.fork({ ...FROM, executionId, ...own })).output).toEqual({ text: "ok" });
    });

  test("a kept execution is its owner's too", async ({ app, mockModel }) => {
    const { executionId } = await finishedOf({ app, mockModel }, "ann");
    const request = { ...FROM, executionId };

    await expect(app.fork(request)).rejects.toBeInstanceOf(ForkError.SourceNotFound);
    await expect(app.fork({ ...request, ownerId: "bob" })).rejects.toBeInstanceOf(
      ForkError.SourceNotFound,
    );
  });

  test("a kept execution whose thread is gone says no longer whose it was: only an operator forks it, and only dry", async ({
    app,
    mockModel,
  }) => {
    const { executionId, threadId } = await finishedOf({ app, mockModel }, "ann");
    const turns = app.resolve(ExecutionRecordRepository);
    const threadOwner = turns.threadOwner.bind(turns);
    vi.spyOn(turns, "threadOwner").mockImplementation((workflow, tenantId, id) =>
      id === threadId ? Promise.resolve(undefined) : threadOwner(workflow, tenantId, id),
    );
    const request = { ...FROM, ...LIVE, executionId };

    for (const caller of [{}, { ownerId: "ann" }])
      await expect(app.fork({ ...request, ...caller })).rejects.toBeInstanceOf(
        ForkError.SourceNotFound,
      );
    // nor does an operator keep a new execution of it: nobody could say whose data it holds
    await expect(app.fork({ ...request, ...OPERATOR })).rejects.toBeInstanceOf(
      ForkError.SourceNotFound,
    );
    const dry = await app.fork({ ...FROM, executionId, ...OPERATOR });
    expect(dry.fork.operator).toBe("operator-1");
  });

  test("an operator goes around the owner by name, and the audit log of the source says who, for a dry run too; without a name, or with an owner beside, never", async ({
    app,
    mockModel,
  }) => {
    mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const { executionId } = await pausedOf({ app }, "ann");

    for (const caller of [
      { anyOwner: true },
      { ...OPERATOR, ownerId: "ann" },
      { actor: { id: " " }, anyOwner: true },
    ])
      await expect(app.fork({ ...FROM, executionId, ...caller })).rejects.toBeInstanceOf(
        ValidationError.DtoInvalid,
      );
    // named, but not asking to go around
    await expect(app.fork({ ...FROM, executionId, actor: OPERATOR.actor })).rejects.toBeInstanceOf(
      ForkError.SourceNotFound,
    );

    const forked = await app.fork({ ...FROM, executionId, ...OPERATOR });

    expect(forked.fork.operator).toBe("operator-1");
    const rows = await app.auditLogOf({ tenantId: "default", rootExecutionId: executionId });
    expect(rows.filter((one) => one.kind === ExecutionAuditEventKind.Forked)).toEqual([
      expect.objectContaining({
        executionId,
        forkExecutionId: forked.executionId,
        mode: "dry-run",
        // under a pseudonym: no erasure reaches the log
        actor: {
          id: new ActorKeyring({ key: TEST_PSEUDONYM_KEY }).pseudonymOf("default", "operator-1"),
        },
      }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/ann|operator-1/u);
  });
});

describe("#1621 security: whose the fork is", () => {
  const ownerOf = async (
    { app }: Pick<WorkflowFixtures, "app">,
    threadId: string,
  ): Promise<string | undefined> =>
    (
      await app
        .resolve(ExecutionRecordRepository)
        .threadOwner("fork-order-workflow", "default", threadId)
    )?.owner;

  test("the source's owner's, forked by them or by an operator: an erasure of the owner takes both", async ({
    app,
    mockModel,
  }) => {
    const { executionId } = await pausedOf({ app }, "ann");
    mockModel(AnswerOrderAgent);
    const turns = app.resolve(ExecutionRecordRepository);
    const kept = [executionId];
    for (const [caller, audit] of [
      [{ ownerId: "ann" }, undefined],
      [OPERATOR, "operator-1"],
    ] as const) {
      // live, from the approval: the fork rests at its own
      const forked = await app.fork({ ...FROM, ...LIVE, executionId, ...caller });
      expect(await ownerOf({ app }, forked.threadId)).toBe("ann");
      const history = await turns.statusHistory("default", forked.threadId);
      const started = history.find((one) => one.seq === 1);
      expect(started).toMatchObject({ trigger: "start" });
      expect(started?.actor).toBe(audit);
      kept.push(forked.executionId);
    }

    await erasedOn(app, { ownerId: "ann" });

    for (const one of kept)
      expect(await turns.findByTenantIdAndRunId("default", one)).toBeUndefined();
  });

  test("a handed-in record's thread decides nothing: known here it must be the caller's, unknown it has a dry run only", async ({
    app,
    mockModel,
  }) => {
    const { executionId } = await finishedOf({ app, mockModel }, "ann");
    const kept = await recordOf({ app }, executionId);
    const elsewhere = { ...kept, executionId: "elsewhere-1", rootExecutionId: "elsewhere-1" };
    const request = { ...FROM, ...LIVE, executionId: "elsewhere-1" };

    // the thread of ann: whoever hands a record in with its id is not ann for that, a dry run included
    for (const caller of [{}, { ownerId: "bob" }])
      for (const mode of [LIVE, { dryRun: APPROVED }])
        await expect(
          app.fork({ ...request, ...mode, ...caller, records: [sealed(elsewhere)] }),
        ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
    // ann herself forks it dry; live only an execution this application knows
    const own = { ...request, ownerId: "ann", records: [sealed(elsewhere, "ann")] };
    await expect(app.fork(own)).rejects.toBeInstanceOf(ForkError.OutdatedExport);
    expect((await app.fork({ ...own, dryRun: APPROVED })).fork.isVouched).toBe(true);

    // sealed, but nobody here says whose it was: a kept fork of it would escape its owner's erasure
    const unknown = sealed({ ...elsewhere, threadId: "thread-elsewhere" });
    for (const caller of [{}, { ownerId: "bob" }, OPERATOR]) {
      await expect(app.fork({ ...request, ...caller, records: [unknown] })).rejects.toBeInstanceOf(
        ForkError,
      );
      const dry = await app.fork({
        ...{ ...request, ...caller, records: [unknown], dryRun: APPROVED },
      });
      expect(dry.simulation).toBeDefined();
    }
  });
});
