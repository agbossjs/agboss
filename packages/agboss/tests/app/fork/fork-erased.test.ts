/**
 * #1621, security — an export made before an erasure brings nothing of it back, live or dry: not the execution, not an
 * earlier turn of its thread, also when the erasure happens while the fork is prepared. On both stores of the core.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import type { ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { ExecutionRecordRepository } from "../../../src/index.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import {
  sealOfRecord,
  type ExportedExecutionRecord,
} from "../../../src/infrastructure/record-seal.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { erasedOn } from "../../helpers/erased.js";
import { until } from "../../helpers/until.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  approvedReply,
  draftReply,
  DraftKitAgent,
  ForkLoopApplication,
  ForkLoopSqliteApplication,
  KitWorkflowStart,
  ReviewKitAgent,
  SHORTLIST,
} from "./fork-fixture.js";
import { expireHistory, SCOPE } from "./fork-loop-run.js";

sqliteFilePerTest();
beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

type Fixtures = Pick<WorkflowFixtures, "app" | "mockModel">;
const FROM = { fromStep: "review-kit-agent:1" } as const;
/** A live fork from there: it can reach no write. */
const LIVE = { dryRun: false } as const;

/** Runs the loop once and exports it. */
async function exportedRun(
  { app, mockModel }: Fixtures,
  thread: { readonly threadId?: string; readonly ownerId?: string } = {},
): Promise<ExportedExecutionRecord> {
  mockModel(DraftKitAgent).thenReturnAlways(draftReply("d1"));
  mockModel(ReviewKitAgent).thenReturnAlways(approvedReply());
  const { executionId } = await execute(app, KitWorkflowStart, SHORTLIST, thread);
  const record = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", executionId);
  if (record === undefined) throw new Error("no record");
  return {
    ...record,
    seal: sealOfRecord(record, TEST_PSEUDONYM_KEY, { ...SCOPE, ownerId: thread.ownerId }),
  };
}

const refusedAs = (app: Fixtures["app"], request: ForkExecutionRequest) =>
  app.fork(request).then(
    () => "forked",
    (error: unknown) => error,
  );

for (const [store, application] of [
  ["memory", ForkLoopApplication],
  ["SQLite", ForkLoopSqliteApplication],
] as const)
  describe(`#1621 security: an export older than an erasure (${store})`, () => {
    const test = testWith(application, store === "SQLite" ? { storage: "listed" } : undefined);

    test("of the source itself is refused, also once its thread's id is in use again", async ({
      app,
      mockModel,
    }) => {
      const source = await exportedRun({ app, mockModel }, { threadId: "th" });
      const request = { ...FROM, executionId: source.executionId, records: [source] };
      await erasedOn(app, { threadId: "th" });

      for (const mode of [LIVE, {}])
        expect(await refusedAs(app, { ...request, ...mode })).toBeInstanceOf(
          ForkError.OutdatedExport,
        );
      await exportedRun({ app, mockModel }, { threadId: "th" });
      for (const mode of [LIVE, {}])
        expect(await refusedAs(app, { ...request, ...mode })).toBeInstanceOf(
          ForkError.OutdatedExport,
        );
    });

    test("of an earlier turn beside a source that is not erased is refused, naming the turn", async ({
      app,
      mockModel,
    }) => {
      const erased = await exportedRun({ app, mockModel }, { threadId: "th", ownerId: "ann" });
      await erasedOn(app, { ownerId: "ann" });
      // the thread's id is another person's now
      const source = await exportedRun({ app, mockModel }, { threadId: "th", ownerId: "bob" });
      const request = { ...FROM, executionId: source.executionId, ownerId: "bob" };
      await expireHistory(app);

      for (const mode of [LIVE, {}]) {
        expect(
          await refusedAs(app, { ...request, ...mode, records: [erased, source] }),
        ).toMatchObject({
          // live, its seal is looked at first: it was made for another owner
          kind: mode === LIVE ? "untrusted-source" : "outdated-export",
          executionId: erased.executionId,
        });
        const { fork } = await app.fork({ ...request, ...mode, records: [source] });
        expect(fork.sourceExecutionId).toBe(source.executionId);
      }
    });

    test("of another thread is not the fork's: it is left out, sealed or not", async ({
      app,
      mockModel,
    }) => {
      const other = await exportedRun({ app, mockModel }, { ownerId: "ann" });
      await erasedOn(app, { ownerId: "ann" });
      const source = await exportedRun({ app, mockModel }, { ownerId: "bob" });
      await expireHistory(app);

      for (const mode of [LIVE, {}]) {
        const { fork } = await app.fork({
          ...{ ...FROM, ...mode, executionId: source.executionId, ownerId: "bob" },
          records: [{ ...other, seal: undefined }, source],
        });
        expect(fork.sourceExecutionId).toBe(source.executionId);
      }
    });

    test("that happens while the fork is prepared stops it before anything but its id is written", async ({
      app,
      mockModel,
    }) => {
      for (const [ownerId, isExported] of [
        ["ann", true],
        ["bob", false],
      ] as const) {
        const source = await exportedRun({ app, mockModel }, { ownerId });
        if (isExported) await expireHistory(app);
        const leases = app.resolve(ExecutionLeaseRepository);
        const treesOfScope = leases.treesOfScope.bind(leases);
        let erasing: ReturnType<typeof app.eraseData> | undefined;
        vi.spyOn(leases, "treesOfScope").mockImplementationOnce(async (scope, page) => {
          const seen = await treesOfScope(scope, page);
          // #1689: do not advance the fake clock inside a store-call spy (it trips CallTimeout); wait until the mark is written, then let the wait finish after fork returns
          erasing = app.eraseData({ ownerId });
          await until(
            async () =>
              (await leases.unfinishedErasures(1)).some(
                (job) => typeof job.state === "string" && job.state.includes("markedAt"),
              ),
            "the erasure marks the source",
          );
          return seen;
        });
        const turns = app.resolve(ExecutionRecordRepository);
        const [created, appended] = [vi.spyOn(turns, "createThread"), vi.spyOn(turns, "append")];

        const refused = await refusedAs(app, {
          ...{ ...FROM, ...LIVE, executionId: source.executionId, ownerId },
          ...(isExported ? { records: [source] } : {}),
        });
        for (let second = 0; second < 60; second += 1) await app.clock.advance("1s");
        await erasing;

        expect(refused).toBeInstanceOf(
          isExported ? ForkError.OutdatedExport : ForkError.SourceNotFound,
        );
        expect(created).not.toHaveBeenCalled();
        expect(appended).not.toHaveBeenCalled();
        vi.restoreAllMocks();
      }
    });
  });
