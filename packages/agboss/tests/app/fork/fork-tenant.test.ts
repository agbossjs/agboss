/**
 * #1621, security: a fork runs as the tenant the call was allowed for, whatever the record says — a record of another
 * tenant, or one whose two tenant fields disagree, is `fork.source-not-found` before any model call, never replaced by
 * the history's record of the same id, and the refusal names no other tenant.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import type { ExecutionAuditLogRepository } from "../../../src/index.js";
import type { BuiltApp } from "../../../src/app/create-app.js";
import type { ErasureMarks } from "../../../src/app/fork-trust.js";
import { forkIn } from "../../../src/app/fork.js";
import type { ExecutionOptions, ExecutionOutput } from "../../../src/app/types.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import type { ExecutionRecord } from "../../../src/flow/runtime/execution-record.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../../src/infrastructure/execution-history-types.js";
import { sealOfRecord } from "../../../src/infrastructure/record-seal.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import {
  approvedReply,
  draftReply,
  DraftKitAgent,
  ForkLoopApplication,
  KitWorkflowStart,
  ReviewKitAgent,
  SHORTLIST,
} from "./fork-fixture.js";
import { forkLive, SCOPE } from "./fork-loop-run.js";

const test = testWith(ForkLoopApplication);
const OWN = "tenant-a";
const FOREIGN = "tenant-b";

/** A finished run of `OWN`: draft, review (approved), send. */
async function ranOnce({ app, mockModel }: Pick<WorkflowFixtures, "app" | "mockModel">) {
  mockModel(DraftKitAgent).thenReturn(draftReply("d1"));
  const review = mockModel(ReviewKitAgent).thenReturn(approvedReply());
  const source = await execute(app, KitWorkflowStart, SHORTLIST, {
    includeRecord: true,
    tenant: { tenantId: OWN },
  });
  if (source.record === undefined) throw new Error("no record");
  return { executionId: source.executionId, record: source.record, review };
}

/** The run's record as it is exported, of `tenantId`, its contexts naming `named` (none when absent). */
const exportedOf = (
  record: ExecutionRecord,
  executionId: string,
  tenantId: string,
  named?: string,
): ExecutionHistoryRecord =>
  asFixture<ExecutionHistoryRecord>({
    ...record,
    executionId,
    threadId: "exported-thread",
    tenantId,
    application: { name: "fork-loop-application" },
    workflow: { name: "fork-loop-workflow" },
    status: ExecutionHistoryStatus.Finished,
    start: { name: "kit-workflow-start" },
    input: SHORTLIST,
    children: [],
    contexts: { tenant: named === undefined ? {} : { tenantId: named }, execution: {} },
  });

const FROM = { fromStep: "review-kit-agent:1" } as const;

describe("#1621 security: a handed-in record of another tenant", () => {
  test("is no source, and the refusal does not say whose it is", async ({ app, mockModel }) => {
    const { record } = await ranOnce({ app, mockModel });
    const request = {
      ...FROM,
      tenantId: OWN,
      executionId: "elsewhere-1",
      records: [exportedOf(record, "elsewhere-1", FOREIGN, FOREIGN)],
    };

    const refused: unknown = await app.fork(request).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ForkError.SourceNotFound);
    expect(`${String(refused)} ${JSON.stringify(refused)}`).not.toContain(FOREIGN);
  });

  test("whose two tenant fields disagree is refused either way round", async ({
    app,
    mockModel,
  }) => {
    const { record } = await ranOnce({ app, mockModel });

    for (const [tenantId, named] of [
      [OWN, FOREIGN],
      [FOREIGN, OWN],
    ] as const)
      await expect(
        app.fork({
          ...FROM,
          tenantId: OWN,
          executionId: "elsewhere-1",
          records: [exportedOf(record, "elsewhere-1", tenantId, named)],
        }),
      ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
  });

  test("without a tenant in its contexts is the default tenant's: refused for another, run for the default", async ({
    app,
    mockModel,
  }) => {
    const { record, review } = await ranOnce({ app, mockModel });
    review.thenReturn(approvedReply());
    const executionId = "elsewhere-1";

    await expect(
      app.fork({
        ...FROM,
        tenantId: OWN,
        executionId,
        records: [exportedOf(record, executionId, OWN)],
      }),
    ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
    const forked = await app.fork({
      ...FROM,
      executionId,
      records: [exportedOf(record, executionId, "default")],
    });
    expect(forked.fork.sourceKind).toBe("exported-record");
  });

  test("of the id of a kept execution never stands in for it: the history's own is the source", async ({
    app,
    mockModel,
  }) => {
    const { executionId, record, review } = await ranOnce({ app, mockModel });
    review.thenReturn(approvedReply(), approvedReply());

    for (const given of [
      exportedOf(record, executionId, FOREIGN, FOREIGN),
      exportedOf(record, executionId, OWN, OWN),
    ]) {
      const { fork } = await app.fork({ ...FROM, tenantId: OWN, executionId, records: [given] });
      expect(fork).toMatchObject({ sourceKind: "execution-history", isVouched: true });
      expect(fork.sourceThreadId).not.toBe(given.threadId);
    }
  });

  test("beside the caller's own of the same id: the caller's own is the source", async ({
    app,
    mockModel,
  }) => {
    const { record, review } = await ranOnce({ app, mockModel });
    review.thenReturn(approvedReply());
    const executionId = "elsewhere-1";
    const own = exportedOf(record, executionId, OWN, OWN);

    const forked = await app.fork({
      ...FROM,
      tenantId: OWN,
      executionId,
      records: [
        { ...exportedOf(record, executionId, FOREIGN, FOREIGN), threadId: "foreign-thread" },
        own,
      ],
    });

    expect(forked.fork.sourceThreadId).toBe(own.threadId);
  });
});

describe("#1621 security: the caller's own execution", () => {
  test("forks live as its tenant, from the history and from a sealed export", async ({
    app,
    mockModel,
  }) => {
    const { executionId, review } = await ranOnce({ app, mockModel });
    const kept = await app
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId(OWN, executionId);
    if (kept === undefined) throw new Error("no record");
    const sealed = { ...kept, seal: sealOfRecord(kept, TEST_PSEUDONYM_KEY, SCOPE) };
    review.thenReturn(approvedReply(), approvedReply());

    for (const records of [undefined, [sealed]]) {
      const { executionId: forked } = await forkLive(app, {
        ...{ ...FROM, tenantId: OWN, executionId },
        ...(records === undefined ? {} : { records }),
      });
      const again = { ...FROM, executionId: forked };
      review.thenReturn(approvedReply());
      expect((await app.fork({ ...again, tenantId: OWN })).fork.sourceExecutionId).toBe(forked);
      for (const tenantId of [FOREIGN, undefined])
        await expect(app.fork({ ...again, tenantId })).rejects.toBeInstanceOf(
          ForkError.SourceNotFound,
        );
    }
  });

  test("forks for its tenant, and for no other", async ({ app, mockModel }) => {
    const { executionId, review } = await ranOnce({ app, mockModel });
    review.thenReturn(approvedReply());

    const forked = await app.fork({ ...FROM, tenantId: OWN, executionId });

    expect(forked.fork.sourceExecutionId).toBe(executionId);
    for (const tenantId of [FOREIGN, undefined])
      await expect(app.fork({ ...FROM, executionId, tenantId })).rejects.toBeInstanceOf(
        ForkError.SourceNotFound,
      );
  });
});

describe("#1621 security: a record read from the history", () => {
  const recordOf = (more: Partial<ExecutionHistoryRecord>): ExecutionHistoryRecord =>
    asFixture<ExecutionHistoryRecord>({
      executionId: "kept-1",
      threadId: "kept-thread",
      tenantId: OWN,
      application: { name: "fork-loop-application" },
      workflow: { name: "fork-loop-workflow" },
      status: ExecutionHistoryStatus.Finished,
      start: { name: "kit-workflow-start" },
      input: SHORTLIST,
      contexts: { tenant: { tenantId: OWN }, execution: {} },
      steps: [{ step: { nodeId: "kit-workflow-start", visitNumber: 1, component: {} } }],
      scope: [],
      outdatedValues: [],
      toolCalls: [],
      retrievals: [],
      compensations: [],
      children: [],
      pauses: [],
      ...more,
    });

  /** Forks `record` from its start for `OWN`: the options the run was given. */
  async function optionsOf(record: ExecutionHistoryRecord): Promise<ExecutionOptions | undefined> {
    let given: ExecutionOptions | undefined;
    const { workflows } = await applicationOf(ForkLoopApplication);
    await forkIn(
      {
        history: asFixture<ExecutionHistoryRepository>({
          findByTenantIdAndExecutionId: () => Promise.resolve(record),
          findAllByTenantIdAndThreadId: () => Promise.resolve([]),
        }),
        workflows: workflows.map((deps) =>
          asFixture<BuiltApp>({
            bundle: {},
            deps: {
              ...deps,
              guardrails: undefined,
              turns: {
                findByTenantIdAndRunId: () => Promise.resolve(undefined),
                threadOwner: () => Promise.resolve({ owner: undefined }),
              },
            },
          }),
        ),
        auditLog: asFixture<ExecutionAuditLogRepository>({}),
        outboundCalls: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
        newThreadId: () => "fork-thread",
        marks: asFixture<ErasureMarks>({ treesOfScope: () => Promise.resolve({ items: [] }) }),
        execute: (_start, _input, options) => {
          given = options;
          return Promise.resolve(asFixture<ExecutionOutput>({}));
        },
      },
      { tenantId: OWN, executionId: "kept-1", fromStep: "kit-workflow-start" },
    );
    return given;
  }

  it("runs dry with the tenant's other values but its weight, as the tenant the call was allowed for", async () => {
    const options = await optionsOf(
      recordOf({ contexts: { tenant: { tenantId: OWN, weight: 2, plan: "a" }, execution: {} } }),
    );

    expect(options?.tenant).toEqual({ tenantId: OWN, plan: "a" });
  });

  it.each([
    [
      "contexts name another tenant",
      { contexts: { tenant: { tenantId: FOREIGN }, execution: {} } },
    ],
    ["header names another tenant", { tenantId: FOREIGN }],
  ])("is no source when its %s", async (_what, more) => {
    await expect(optionsOf(recordOf(more))).rejects.toBeInstanceOf(ForkError.SourceNotFound);
  });

  it.each([
    ["still runs", { status: ExecutionHistoryStatus.Running }, ForkError.RunningHeader],
    ["was compacted", { payloadCompacted: true as const }, ForkError.PayloadCompacted],
    [
      "could not be unsealed",
      { checkpointUnreadable: true as const },
      ForkError.CheckpointUnreadable,
    ],
  ])("that %s keeps no contexts: refused for what it is", async (_what, more, refusal) => {
    const record = recordOf({ ...more, contexts: { tenant: {}, execution: {} } });

    await expect(optionsOf(record)).rejects.toBeInstanceOf(refusal);
  });
});
