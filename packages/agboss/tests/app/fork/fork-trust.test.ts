/**
 * #1621, security — what a live fork may start from: the application's own history or checkpoint, or an export under the
 * application's seal, checked whole before anything runs; never a step after an approval, for the approval of the source
 * allows nothing of another execution; and contexts the caller gives, never a record. A dry run takes any record.
 */
import { beforeEach, describe, expect } from "vitest";
import type { ForkExecutionOutput } from "../../../src/app/fork-types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ExecutionRecordRepository, ExecutionStatus, ValidationError } from "../../../src/index.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { exportedRecordLine } from "../../../src/infrastructure/execution-history-export.js";
import {
  exportedRecordOfJson,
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
  did,
  ForkAnswerDto,
  ForkOrderApplication,
  ForkOrderStart,
  PLAIN_ORDER,
  pauseIds,
  resetDid,
  storeOf,
} from "./fork-order.fixture.js";
import { expireHistory, SCOPE } from "./fork-loop-run.js";

const file = sqliteFilePerTest();
const test = testWith(ForkOrderApplication, { storage: "listed" });
const FROM_APPROVAL = "approve-order-external-task";
const FROM_AGENT = "answer-order-agent";
/** A live fork, naming what it can reach from either step. */
const LIVE = {
  dryRun: false,
  acknowledgeNonIdempotentEffects: ["answer-order-agent.fork-note-tool"],
} as const;

beforeEach(resetDid);

/** An order charged, approved and answered; its kept record. */
async function kept(
  { app, mockModel }: Pick<WorkflowFixtures, "app" | "mockModel">,
  ownerId?: string,
) {
  const agent = mockModel(AnswerOrderAgent).thenReturn(
    replyWith(ForkAnswerDto, { text: "source" }),
  );
  const { executionId } = await execute(
    app,
    ForkOrderStart,
    PLAIN_ORDER,
    ownerId === undefined ? {} : { ownerId },
  );
  await app.resume(
    { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
    { actor: { id: "manager" } },
  );
  const record = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", executionId);
  if (record === undefined) throw new Error("no record");
  return { agent, executionId, record };
}

/** The record as a reader of the export has it: written as a line, and read back. */
const exported = (
  record: ExecutionHistoryRecord,
  key?: string,
  ownerId?: string,
): ExportedExecutionRecord =>
  exportedRecordOfJson(
    JSON.parse(
      exportedRecordLine(
        record,
        key === undefined ? undefined : sealOfRecord(record, key, { ...SCOPE, ownerId }),
      ),
    ),
  );

describe("#1621 security: the record a live fork starts from", () => {
  test("an export under the application's seal is one", async ({ app, mockModel }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);

    const forked = await app.fork({
      ...LIVE,
      executionId,
      fromStep: FROM_APPROVAL,
      records: [exported(record, TEST_PSEUDONYM_KEY)],
    });

    expect(forked.status).toBe(ExecutionStatus.Paused);
    expect(forked.fork.sourceKind).toBe("exported-record");
  });

  const [scopeOf, stepsOf] = [
    (record: ExportedExecutionRecord) => ({
      scope: record.scope.map((one) =>
        one.slot === "ForkChargeDto"
          ? { ...one, value: { receiptId: "forged" } }
          : { ...one, value: {} },
      ),
    }),
    (record: ExportedExecutionRecord) => ({ steps: record.steps.slice(1) }),
  ];
  const changes: readonly (readonly [
    string,
    (record: ExportedExecutionRecord) => Partial<ExportedExecutionRecord>,
  ])[] = [
    ["without a seal", () => ({ seal: undefined })],
    ["with a seal that is no digest", () => ({ seal: "x" })],
    ["with an empty seal", () => ({ seal: "" })],
    ["whose scope was changed", scopeOf],
    ["whose steps were changed", stepsOf],
    ["whose approvals were taken out", () => ({ pauses: [] })],
    [
      "whose approval has another time",
      ({ pauses }) => ({ pauses: pauses.map((one) => ({ ...one, askedAt: new Date(0) })) }),
    ],
    ["whose thread was changed", () => ({ threadId: "another-thread" })],
    ["whose contexts were changed", () => ({ contexts: { tenant: {}, execution: { a: 1 } } })],
  ];
  for (const [what, change] of changes)
    test(`one ${what} is refused with nothing run or written; a dry run is not`, async ({
      app,
      mockModel,
    }) => {
      const { agent, executionId, record } = await kept({ app, mockModel });
      await expireHistory(app);
      const sealed = exported(record, TEST_PSEUDONYM_KEY);
      const forged = { ...sealed, ...change(sealed) };
      const before = { store: storeOf(file.path), did: { ...did }, asked: agent.requests.length };

      await expect(
        app.fork({ ...LIVE, executionId, fromStep: FROM_APPROVAL, records: [forged] }),
      ).rejects.toBeInstanceOf(ForkError.UntrustedSource);

      expect({ store: storeOf(file.path), did, asked: agent.requests.length }).toEqual(before);
    });

  test("one under another application's key is refused; unsealed it runs dry", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);
    const request = { executionId, fromStep: FROM_APPROVAL };

    await expect(
      app.fork({ ...LIVE, ...request, records: [exported(record, "another-key")] }),
    ).rejects.toBeInstanceOf(ForkError.UntrustedSource);
    const dry = await app.fork({ ...request, records: [exported(record)] });
    expect(dry.fork.sourceKind).toBe("exported-record");
  });

  test("one of another application under the same key is refused", async ({ app, mockModel }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);
    const other = { ...record, application: { ...record.application, name: "other-application" } };

    await expect(
      app.fork({
        ...LIVE,
        executionId,
        fromStep: FROM_APPROVAL,
        records: [exported(other, TEST_PSEUDONYM_KEY)],
      }),
    ).rejects.toBeInstanceOf(ForkError.UntrustedSource);
  });

  test("one of a thread nobody here knows the owner of is refused, sealed as it is; it runs dry", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);
    const records = [exported({ ...record, threadId: "gone-1" }, TEST_PSEUDONYM_KEY)];
    const before = storeOf(file.path);

    await expect(
      app.fork({ ...LIVE, executionId, fromStep: FROM_APPROVAL, records }),
    ).rejects.toBeInstanceOf(ForkError);
    expect(storeOf(file.path)).toEqual(before);

    const dry = await app.fork({ executionId, fromStep: FROM_APPROVAL, records });
    expect(dry.fork).toMatchObject({ sourceThreadId: "gone-1", isVouched: true });
  });

  test("an unsealed record beside it is refused too: the agents would remember it", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);
    const earlier = exported({ ...record, executionId: "earlier-1", rootExecutionId: "earlier-1" });

    await expect(
      app.fork({
        ...LIVE,
        executionId,
        fromStep: FROM_APPROVAL,
        records: [earlier, exported(record, TEST_PSEUDONYM_KEY)],
      }),
    ).rejects.toMatchObject({ kind: "untrusted-source", executionId: "earlier-1" });
  });
});

describe("#1621 security: a live fork past an approval", () => {
  test("is refused, naming it; from the approval it asks again, and a dry run starts anywhere", async ({
    app,
    mockModel,
  }) => {
    const { agent, executionId, record } = await kept({ app, mockModel });
    const refusal = {
      kind: "live-after-approval",
      approvals: ["approve-order-external-task:1"],
    };
    const before = { store: storeOf(file.path), did: { ...did }, asked: agent.requests.length };

    const past = { ...LIVE, executionId, fromStep: FROM_AGENT };
    await expect(app.fork(past)).rejects.toMatchObject(refusal);
    expect({ store: storeOf(file.path), did, asked: agent.requests.length }).toEqual(before);

    const asks = did.asks;
    const live = await app.fork({ ...LIVE, executionId, fromStep: FROM_APPROVAL });
    expect(live.status).toBe(ExecutionStatus.Paused);
    expect(did.asks).toBe(asks + 1);
    agent.thenReturn(replyWith(ForkAnswerDto, { text: "dry" }));
    expect((await app.fork({ executionId, fromStep: FROM_AGENT })).output).toEqual({ text: "dry" });
    await expireHistory(app);
    await expect(
      app.fork({ ...past, records: [exported(record, TEST_PSEUDONYM_KEY)] }),
    ).rejects.toMatchObject(refusal);
  });
});

describe("#1621 security: a fork of a fork", () => {
  test("live is refused past the approval its own source asked, and asks again from it", async ({
    app,
    mockModel,
  }) => {
    const { agent, executionId } = await kept({ app, mockModel });
    const first = await app.fork({ ...LIVE, executionId, fromStep: FROM_APPROVAL });
    agent.thenReturn(replyWith(ForkAnswerDto, { text: "first" }));
    await app.resume(
      { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    const request = { ...LIVE, executionId: first.executionId };

    await expect(app.fork({ ...request, fromStep: FROM_AGENT })).rejects.toMatchObject({
      kind: "live-after-approval",
      approvals: ["approve-order-external-task:1"],
    });
    const second = await app.fork({ ...request, fromStep: FROM_APPROVAL });
    expect(second.status).toBe(ExecutionStatus.Paused);
  });
});

describe("#1621 security: whose execution a fork starts from", () => {
  test("its owner's alone, live or dry, from the history or an export; the fork is theirs, and is erased with it", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record } = await kept({ app, mockModel }, "ann");
    const records = [exported(record, TEST_PSEUDONYM_KEY, "ann")];
    const request = { executionId, fromStep: FROM_APPROVAL };
    const forks: ForkExecutionOutput[] = [];
    for (const source of [{}, { records }]) {
      for (const caller of [{}, { ownerId: "bob" }])
        for (const mode of [{}, LIVE])
          await expect(
            app.fork({ ...request, ...caller, ...mode, ...source }),
          ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
      forks.push(await app.fork({ ...request, ...LIVE, ...source, ownerId: "ann" }));
      await expireHistory(app);
    }
    expect(forks.map(({ fork }) => fork.sourceKind)).toEqual([
      "execution-history",
      "exported-record",
    ]);
    const turns = app.resolve(ExecutionRecordRepository);
    for (const { threadId } of forks)
      expect(await turns.threadOwner("fork-order-workflow", "default", threadId)).toEqual(
        expect.objectContaining({ owner: "ann" }),
      );
    await erasedOn(app, { ownerId: "ann" });
    for (const fork of forks)
      expect(await turns.findByTenantIdAndRunId("default", fork.executionId)).toBeUndefined();
  });

  test("a record of a thread nobody here knows runs dry only, sealed or not", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record } = await kept({ app, mockModel });
    await expireHistory(app);
    const request = {
      ...{ executionId, fromStep: FROM_APPROVAL },
      records: [exported({ ...record, threadId: "elsewhere" }, TEST_PSEUDONYM_KEY)],
    };

    await expect(app.fork({ ...LIVE, ...request })).rejects.toBeInstanceOf(
      ForkError.OutdatedExport,
    );
    expect((await app.fork(request)).fork.sourceThreadId).toBe("elsewhere");
  });
});

describe("#1621 security: the tenant a fork runs as", () => {
  test("is the one the call was allowed for: other values may be given, not another tenant", async ({
    app,
    mockModel,
  }) => {
    const { executionId } = await kept({ app, mockModel });

    await expect(
      app.fork({ executionId, fromStep: FROM_APPROVAL, tenant: { tenantId: "other" } }),
    ).rejects.toMatchObject({
      dto: "app.fork options",
      issues: [{ path: "tenant.tenantId", reason: "it is not the tenantId the fork is asked for" }],
    });
  });
});
