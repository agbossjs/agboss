/**
 * #1621, security — a live fork is kept with what it was made from: an erasure of the source's thread or owner takes the whole
 * thread of the fork, over forks of forks, and names it. A dry run is kept with nothing. On both stores of the core.
 */
import { describe, expect } from "vitest";
import { EraseStatus } from "../../../src/app/erase-types.js";
import { ExecutionRecordRepository } from "../../../src/index.js";
import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { erasedOn } from "../../helpers/erased.js";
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

sqliteFilePerTest();
type Fixtures = Pick<WorkflowFixtures, "app" | "mockModel">;
const FROM = { fromStep: "review-kit-agent:1" } as const;
const LIVE = { ...FROM, dryRun: false } as const;

/** A run of the loop, on a thread of its own unless it is given one. */
const ranOn = async (
  { app, mockModel }: Fixtures,
  options: { readonly threadId?: string; readonly ownerId?: string } = {},
) => {
  mockModel(DraftKitAgent).thenReturnAlways(draftReply("d1"));
  mockModel(ReviewKitAgent).thenReturnAlways(approvedReply());
  return execute(app, KitWorkflowStart, SHORTLIST, options);
};

const isKept = async (app: Fixtures["app"], executionId: string) =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId)) !==
  undefined;

for (const [store, application] of [
  ["memory", ForkLoopApplication],
  ["SQLite", ForkLoopSqliteApplication],
] as const)
  describe(`#1621 security: the erasure of a fork with its source (${store})`, () => {
    const test = testWith(application, store === "SQLite" ? { storage: "listed" } : undefined);

    for (const by of ["threadId", "ownerId"] as const)
      test(`by ${by}: the fork, its later turns and the fork of the fork are gone, and the report names both threads`, async ({
        app,
        mockModel,
      }) => {
        const keys = { threadId: "th", ownerId: "ann" };
        const source = await ranOn({ app, mockModel }, keys);
        const other = await ranOn({ app, mockModel }, { ownerId: "bob" });
        const owned = { ...LIVE, ownerId: "ann" };
        const fork = await app.fork({ ...owned, executionId: source.executionId });
        const again = await app.fork({ ...owned, executionId: fork.executionId });
        const later = await ranOn({ app, mockModel }, { threadId: fork.threadId, ownerId: "ann" });

        const report = await erasedOn(
          app,
          by === "ownerId" ? { ownerId: "ann" } : { threadId: "th" },
        );

        expect(report.status).toBe(EraseStatus.Completed);
        for (const { executionId } of [source, fork, again, later])
          expect(await isKept(app, executionId)).toBe(false);
        expect(await isKept(app, other.executionId)).toBe(true);
        // an owner's own request reaches the owner's forks by itself: they need no request of their own
        expect(report.forks.map((one) => one.threadId).sort()).toEqual(
          by === "ownerId" ? [] : [fork.threadId, again.threadId].sort(),
        );
      });

    test("the thread is on the fork's claim, before anything of the fork is written", async ({
      app,
      mockModel,
    }) => {
      const { executionId, threadId } = await ranOn({ app, mockModel }, { ownerId: "ann" });
      const leases = app.resolve(ExecutionLeaseRepository);
      const claims: unknown[] = [];
      const claim = leases.claimExecutionId.bind(leases);
      leases.claimExecutionId = (identity) => {
        claims.push(identity);
        return claim(identity);
      };

      const fork = await app.fork({ ...LIVE, executionId, ownerId: "ann" });

      expect(claims[0]).toMatchObject({
        executionId: fork.executionId,
        threadId: fork.threadId,
        ownerId: "ann",
        forkedFrom: { rootExecutionId: executionId, threadId, ownerId: "ann" },
      });
      expect(fork.threadId).not.toBe(threadId);
    });

    test("a dry run is no fork of anything", async ({ app, mockModel }) => {
      const { executionId, threadId } = await ranOn({ app, mockModel });

      await app.fork({ ...FROM, executionId });

      expect((await erasedOn(app, { threadId })).forks).toEqual([]);
    });
  });
