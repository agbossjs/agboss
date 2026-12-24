/**
 * #1471: an erasure at whose trees a store call fails. No tree keeps another from its turn, one lost call never gives up a
 * live undo, a tree that is erased already is no failure, and what cannot be marked is named and keeps every store from
 * erasing — on the core's in-memory and SQLite stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { erasedFencedOf } from "../../src/app/cancel-fenced.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { NewTurn } from "../../src/turns/types.js";
import { seconds, usd, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { BACKENDS } from "./erase-actor.fixture.js";
import {
  CheckoutApplication,
  Clerk,
  ReceiptDto,
  resetSeen,
  Start,
} from "./fixtures/run-context.workflow.js";
import { erasedOn } from "../helpers/erased.js";

sqliteFilePerTest();
beforeEach(resetSeen);
afterEach(() => vi.restoreAllMocks());

const TENANT: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "default" };
const leasesOf = (app: TestApp) => app.resolve(ExecutionLeaseRepository);
const claim = async (app: TestApp, ids: readonly string[]) => {
  for (const executionId of ids)
    await leasesOf(app).claimExecutionId({ executionId, tenantId: "default", ownerId: "ann" });
};
const marksOf = async (app: TestApp) =>
  Object.fromEntries(
    (await leasesOf(app).treesOfScope(TENANT, { limit: 10 })).items.map((tree) => [
      tree.rootExecutionId,
      tree.isErased,
    ]),
  );
const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
const BAD_ROW = `CREATE TRIGGER bad BEFORE UPDATE OF erased_at ON agboss_tree_fences
  WHEN NEW.root_execution_id = 'b' BEGIN SELECT RAISE(ABORT, 'bad row'); END`;

const sqlite = testWith(SqliteCheckoutApplication, { storage: "listed" });
const APPS = [
  ["in memory", testWith(CheckoutApplication)],
  ["on SQLite", sqlite],
] as const;

describe("a tree the SQLite store cannot mark", () => {
  sqlite("keeps no other from its mark, and is named", async ({ app }) => {
    await app.ready();
    await claim(app, ["a", "b", "c"]);
    app.resolve(SqliteConnection).database.exec(BAD_ROW);

    const failure = await failureOf(app.eraseData({ ownerId: "ann" }));

    expect(failure).toMatchObject({ code: "erasure.trees-failed", executionIds: ["b"] });
    expect(await marksOf(app)).toEqual({ a: true, b: false, c: true });
  });

  sqlite("keeps every store from erasing until it is marked", async ({ app }) => {
    await app.ready();
    const workflow = "checkout-workflow";
    const turn: NewTurn = {
      ...{ runId: "b", threadId: "t-9", tenantId: "default", workflow, task: "task" },
      ...{ replyWith: "reply", status: "cancelled", stopReason: "", route: [], steps: [] },
      ...{ costUsd: usd(0.01), promptVersion: "p1", modelVersion: "m1", replayOf: null },
      ...{ configVersion: null, configHash: null },
    };
    const records = app.resolve(ExecutionRecordRepository);
    await records.createThread({ workflow, tenantId: "default", threadId: "t-9", ownerId: "ann" });
    await records.append(turn);
    // claimed with no key: only its record ties the tree to the owner
    await leasesOf(app).claimExecutionId({ executionId: "b", tenantId: "default" });
    const trees = app.resolve(ExecutionTreeRepository);
    const tree = { tenantId: "default", rootExecutionId: "b" };
    const { database } = app.resolve(SqliteConnection);
    database.exec(BAD_ROW);

    expect(await failureOf(app.eraseData({ ownerId: "ann" }, { abandonUndo: true }))).toMatchObject(
      { code: "erasure.trees-failed", executionIds: ["b"], step: "mark" },
    );
    // nothing else names this tree: with its record erased the next attempt would not find it
    expect((await records.findByTenantIdAndRunId("default", "b"))?.task).toBe("task");

    database.exec("DROP TRIGGER bad");
    const report = await erasedOn(app, { ownerId: "ann" });
    expect(report).toMatchObject({
      status: EraseStatus.Completed,
      trees: { total: 1 },
      unfinishedUndo: [],
    });
    const [left] = database
      .prepare("SELECT count(*) AS rows FROM agboss_tree_fences WHERE erased_at IS NULL")
      .all();
    expect(left).toEqual({ rows: 0 });
    expect(await failureOf(trees.saveIfAbsentInTree(tree, "note", { text: "late" }))).toMatchObject(
      { code: "execution.erased" },
    );
  });
});

describe.each(APPS)("an application's own stores (%s)", (_name, test) => {
  test("a tree another erasure marks between the two writes of its cancel is no failure", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
    await app.ready();
    await execute(app, Start, { text: "go" }, { ownerId: "ann" });
    const leases = leasesOf(app);
    const real = leases.requestCancel.bind(leases);
    vi.spyOn(leases, "requestCancel").mockImplementationOnce(async (tree, ...rest) => {
      const done = await real(tree, ...rest);
      await leases.markErased(tree);
      return done;
    });

    expect((await erasedOn(app, { ownerId: "ann" })).status).toBe(EraseStatus.Completed);
  });

  test("a store that refuses the cancel's tree key as erased, the fence row still there, is no failure", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
    await app.ready();
    await execute(app, Start, { text: "go" }, { ownerId: "ann" });
    const trees = app.resolve(ExecutionTreeRepository);
    const real = trees.saveIfAbsentInTree.bind(trees);
    const refused: string[] = [];
    vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation((tree, key, value) => {
      if (key !== CANCEL_REQUEST_KEY) return real(tree, key, value);
      refused.push(tree.rootExecutionId);
      const { tenantId, rootExecutionId } = tree;
      return Promise.reject(
        erasedFencedOf({
          ...{ scopeKey: key, name: key, tenantId, rootExecutionId, token: 1 },
          leaseExecutionId: rootExecutionId,
        }),
      );
    });

    const report = await erasedOn(app, { ownerId: "ann" });

    expect(refused).toHaveLength(1);
    // the drain and the mark still follow: the tree is erased, not left out
    expect(report).toMatchObject({
      status: EraseStatus.Completed,
      trees: { total: 1, cancelled: 0 },
      unfinishedUndo: [],
    });
    expect(Object.values(await marksOf(app))).toEqual([true]);
  });

  test("a tree that could not be marked is named by the error and the status, with the request, which runs again at once", async ({
    app,
  }) => {
    await app.ready();
    await claim(app, ["a", "b"]);
    const leases = leasesOf(app);
    const real = leases.markErased.bind(leases);
    const marking = vi
      .spyOn(leases, "markErased")
      .mockImplementation((tree) =>
        tree.rootExecutionId === "b" ? Promise.reject(new Error("bad row")) : real(tree),
      );

    const failure = await failureOf(app.eraseData({ ownerId: "ann" }));

    const [job] = await leases.unfinishedErasures(5);
    expect(failure).toMatchObject({ code: "erasure.trees-failed", jobId: job?.jobId });
    const status = await app.erasureStatus(job?.jobId ?? "");
    expect(status).toMatchObject({ status: EraseStatus.Running, unfinishedUndo: ["b"] });

    marking.mockRestore();
    const report = await erasedOn(app, { ownerId: "ann" });
    // marked now: the final report does not name it any more
    expect(report).toMatchObject({
      jobId: job?.jobId,
      status: EraseStatus.Completed,
      unfinishedUndo: [],
    });
  });
});

/** A control whose cancel of a live tree is lost `lost` times before it is heard, and a clock its sleeps move. */
function losing(lost: number) {
  let calls = 0;
  let slept = 0;
  let isTold = false;
  const control: ExecutionControl = {
    cancelExecution: () => {
      calls += 1;
      if (calls <= lost) return Promise.reject(new Error("connection reset"));
      isTold = true;
      return Promise.resolve(ExecutionCancelOutcome.Requested);
    },
    executionStateOf: () =>
      Promise.resolve({
        status: isTold ? DurableExecutionStatus.Cancelled : DurableExecutionStatus.Running,
      }),
    claimExecutionId: () => Promise.resolve(true),
  };
  const clock = {
    now: () => new Date(1_000_000 + slept),
    monotonicNow: () => slept,
    sleep: (delay: Milliseconds) => {
      slept += delay;
      return Promise.resolve();
    },
  };
  return { control, clock, told: () => ({ calls, slept }) };
}

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "a cancel that is lost (%s)",
  (_name, make) => {
    const seeded = async () => {
      const backend = make();
      await backend.leases.claimExecutionId({
        ...{ executionId: "live", tenantId: "default", ownerId: "ann", threadId: "t" },
      });
      return backend;
    };

    it.each([true, false])(
      "is asked for again while the drain has time left, abandonUndo %s",
      async (abandonUndo) => {
        const backend = await seeded();
        const { control, clock, told } = losing(1);

        const report = await eraseDataIn(
          backend.surface({ control, clock, stores: {} }),
          { ownerId: "ann" },
          { abandonUndo },
        );

        expect(report).toMatchObject({
          status: EraseStatus.Completed,
          unfinishedUndo: [],
          trees: { total: 1, cancelled: 1 },
        });
        // and the lease its holders have
        expect(told()).toStrictEqual({ calls: 2, slept: 1000 + EXECUTION_LEASE });
      },
    );

    it("is a failure only at the drain's end, and only then abandonUndo gives its undo up", async () => {
      const backend = await seeded();
      const { control, clock, told } = losing(100);
      const surface = backend.surface({ control, clock, stores: {} });
      const undoDrainTimeout = seconds(3);

      const failure = await failureOf(
        eraseDataIn(surface, { ownerId: "ann" }, { undoDrainTimeout }),
      );
      expect(failure).toMatchObject({ executionIds: ["live"], step: "cancel" });
      expect(told()).toStrictEqual({ calls: 4, slept: 3000 });

      const report = await eraseDataIn(
        surface,
        { ownerId: "ann" },
        { undoDrainTimeout, abandonUndo: true },
      );
      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: ["live"] });
      expect(told()).toStrictEqual({ calls: 8, slept: 6000 + EXECUTION_LEASE });
    });
  },
);
