/**
 * #1471 (ADR-0037) — the engine of `app.eraseData` for a tenant, an owner or a thread, on the in-memory and the SQLite
 * lease stores: the report it builds, the drain of the live trees, the progress it saves per store, the status and
 * cancel of a request, the scrub of the write-ahead log and the recovery sweep that finishes what nobody runs.
 */
import { describe, expect, it, vi } from "vitest";
import { eraseDataIn, optionsOfJob, type ErasureLeft } from "../../src/app/erase-data.js";
import { cancelErasureIn, erasureStatusIn } from "../../src/app/erase-jobs.js";
import {
  EMPTY,
  keptOf,
  progressOf,
  reportOf,
  reported,
  type Progress,
} from "../../src/app/erase-report.js";
import { residueOf, withResidue } from "../../src/app/erase-scrub.js";
import {
  ErasureError,
  ErasureStep,
  ErasureTreesFailedError,
  SAMPLE,
  type Census,
} from "../../src/app/erase-scope.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import { EraseStatus, type EraseReport } from "../../src/app/erase-types.js";
import {
  DurableExecutionStatus,
  type DurableExecutionState,
  type ExecutionCancelRequest,
  type ExecutionTreeOfThread,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import { ExecutionCancelOutcome } from "../../src/app/execution-control.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "../../src/infrastructure/execution-erasure.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { minutes, seconds, usd, type Milliseconds } from "../../src/units/index.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { RagSource } from "../../src/rag/rag-source.js";
import { RagScope, type RagDeleteOptions } from "../../src/rag/types.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { BACKENDS, swept, type ActorBackend } from "./erase-actor.fixture.js";

const KEPT_WHY = "opaque ids, fence state, amounts or marks: no personal data";
const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "default",
  ownerId,
});
const tenantScope: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "default" };
const threadScope = (threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId: "default",
  threadId,
});

const censusOf = (over: Partial<Census> = {}): Census => ({
  total: 0,
  notSelected: 0,
  executions: [],
  threads: new Set(),
  ...over,
});

const stored = (erased: number): StoreErasure => ({
  erased: { rows: erased },
  tombstoned: {},
  cleared: {},
  notSelected: [],
});

describe("#1471: the report of a request", () => {
  it("a store's report keeps its four counts", () => {
    expect(
      reportOf({
        erased: { a: 1 },
        tombstoned: { b: 2 },
        cleared: { c: 3 },
        notSelected: ["d"],
      }),
    ).toStrictEqual({
      erased: { a: 1 },
      tombstoned: { b: 2 },
      cleared: { c: 3 },
      notSelected: ["d"],
    });
  });

  it("names the collections that stay, by store, with why", () => {
    const [backend] = BACKENDS.map((make) => make());
    expect(keptOf(backend?.surface() ?? failed())).toStrictEqual(
      ["agboss_snapshots", "agboss_builds", "agboss_build_instances"].map((collection) => ({
        store: "records",
        collection,
        why: KEPT_WHY,
      })),
    );
    expect(keptOf({ stores: {} })).toStrictEqual([]);
    expect(keptOf({ stores: { plain: {} } })).toStrictEqual([]);
  });

  it("reads a progress record, and anything else is empty", () => {
    const progress: Progress = {
      cancelled: 2,
      stores: { records: reportOf(stored(4)) },
      unfinishedUndo: ["r-1"],
    };
    expect(progressOf(JSON.stringify(progress))).toStrictEqual(progress);
    expect(progressOf("not json")).toBe(EMPTY);
    expect(progressOf("null")).toBe(EMPTY);
    expect(progressOf("7")).toBe(EMPTY);
    expect(progressOf('{"cancelled":1}')).toBe(EMPTY);
    expect(progressOf('"stores"')).toBe(EMPTY);
    expect(EMPTY).toStrictEqual({ cancelled: 0, stores: {}, unfinishedUndo: [] });

    const base = { cancelled: 0, stores: {}, unfinishedUndo: [] };
    for (const extra of [
      { markedAt: "100" },
      { isOwnErased: "true" },
      { abandon: "x" },
      { abandon: { undoDrainTimeout: "5" } },
      { waiting: null },
      { waiting: [] },
      { waiting: { since: "1", lookedAt: 2, untold: [] } },
      { waiting: { since: 1, lookedAt: "2", untold: [] } },
      { waiting: { since: 1, lookedAt: 2, untold: "x" } },
    ])
      expect(progressOf(JSON.stringify({ ...base, ...extra }))).toBe(EMPTY);

    const validAbandon = { ...base, abandon: {} };
    expect(progressOf(JSON.stringify(validAbandon))).toStrictEqual(validAbandon);
    const validFull = {
      ...base,
      markedAt: 10,
      isOwnErased: true,
      abandon: { undoDrainTimeout: 5 },
      waiting: { since: 1, lookedAt: 2, untold: [] },
    };
    expect(progressOf(JSON.stringify(validFull))).toStrictEqual(validFull);
  });

  it("an owner's report names who is selected, the notice of actors and the census", () => {
    const executions = Array.from({ length: SAMPLE }, (_, i) => `e-${String(i)}`);
    const report = reported(
      owner("u-1"),
      { jobId: "job-1", status: EraseStatus.Completed },
      {
        progress: { cancelled: 3, stores: { records: reportOf(stored(1)) }, unfinishedUndo: ["r"] },
        census: censusOf({ total: SAMPLE, notSelected: 1, executions, threads: new Set(["t-1"]) }),
        kept: [{ store: "records", collection: "c", why: "w" }],
      },
    );
    expect(report).toStrictEqual({
      jobId: "job-1",
      status: "completed",
      selector: { tenantId: "default", ownerId: "u-1" },
      trees: { total: SAMPLE, cancelled: 3, notSelected: 1 },
      stores: { records: reportOf(stored(1)) },
      kept: [{ store: "records", collection: "c", why: "w" }],
      unfinishedUndo: ["r"],
      forks: [],
      notices: [
        "identities recorded as actors in other owners' executions (who answered a pause, who was assigned, who gave a command) are not selected by an owner: anonymise each with the actor selector",
        "1 execution tree of this tenant carry neither the owner this request names nor a record that ties them to one (they were started without it): an owner's erasure does not select them, a tenant erasure does",
      ],
      outOfReach: {
        tracingBackend: true,
        logs: true,
        backups: true,
        inFlightObjectStoragePuts: true,
        gitEvalCases: {
          selector: "--tenant default --owner u-1",
          erasedExecutionCount: SAMPLE,
          erasedThreadCount: 1,
          sampleExecutionIds: executions,
          sampleThreadIds: ["t-1"],
          truncated: false,
        },
      },
    });
  });

  it("a thread's report selects by thread and says its trees in the plural", () => {
    const report = reported(
      threadScope("t-1"),
      { jobId: "job-2", status: EraseStatus.DryRun },
      { progress: EMPTY, census: censusOf({ notSelected: 2 }), kept: [] },
    );
    expect(report.selector).toStrictEqual({ tenantId: "default", threadId: "t-1" });
    expect(report.notices).toStrictEqual([
      "2 execution trees of this tenant carry neither the thread this request names nor a record that ties them to one (they were started without it): a thread's erasure does not select them, a tenant erasure does",
    ]);
    expect(report.outOfReach.gitEvalCases.selector).toBe("--tenant default --thread t-1");
  });

  it("a tenant's report has neither notice and the sample is cut at 100", () => {
    const executions = Array.from({ length: SAMPLE + 1 }, (_, i) => `e-${String(i)}`);
    const threads = new Set(Array.from({ length: SAMPLE + 1 }, (_, i) => `t-${String(i)}`));
    const report = reported(
      tenantScope,
      { jobId: "job-3", status: EraseStatus.Completed },
      {
        progress: EMPTY,
        census: censusOf({ total: SAMPLE + 1, executions, threads }),
        kept: [],
      },
    );
    expect(report.selector).toStrictEqual({ tenantId: "default" });
    expect(report.notices).toStrictEqual([]);
    expect(report.outOfReach.gitEvalCases.sampleExecutionIds).toStrictEqual(
      executions.slice(0, SAMPLE),
    );
    expect(report.outOfReach.gitEvalCases.sampleThreadIds).toStrictEqual(
      [...threads].slice(0, SAMPLE),
    );
    expect(report.outOfReach.gitEvalCases.truncated).toBe(true);
  });

  it("is truncated when only the executions or only the threads pass the sample, and not at it", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `x-${String(i)}`);
    const truncated = (total: number, threads: number): boolean =>
      reported(
        tenantScope,
        { jobId: "j", status: EraseStatus.Completed },
        {
          progress: EMPTY,
          census: censusOf({
            total,
            executions: many(Math.min(total, SAMPLE)),
            threads: new Set(many(threads)),
          }),
          kept: [],
        },
      ).outOfReach.gitEvalCases.truncated;
    expect(truncated(SAMPLE, SAMPLE)).toBe(false);
    expect(truncated(SAMPLE + 1, 0)).toBe(true);
    expect(truncated(0, SAMPLE + 1)).toBe(true);
  });
});

/** A store that is erased by scope and counts how often. */
class Counting {
  calls = 0;
  readonly seen: ErasureTarget[] = [];
  constructor(
    private readonly erased: number,
    private readonly failure?: Error,
  ) {}
  eraseData(target: ErasureTarget): Promise<StoreErasure> {
    this.calls += 1;
    this.seen.push(target);
    return this.failure === undefined
      ? Promise.resolve(stored(this.erased))
      : Promise.reject(this.failure);
  }
}

/** The runs a fake control keeps, by root, and what it was told. */
class Control implements ExecutionControl {
  readonly cancelled: ExecutionCancelRequest[] = [];
  readonly states = new Map<string, DurableExecutionState>();
  /** When set, a root is over once this many reads of its state were made. */
  readonly overAfter = new Map<string, number>();
  readonly reads = new Map<string, number>();
  cancelExecution(request: ExecutionCancelRequest) {
    this.cancelled.push(request);
    return Promise.resolve(ExecutionCancelOutcome.Requested);
  }
  executionStateOf(tree: ExecutionTreeOfThread): Promise<DurableExecutionState> {
    const read = (this.reads.get(tree.rootExecutionId) ?? 0) + 1;
    this.reads.set(tree.rootExecutionId, read);
    const after = this.overAfter.get(tree.rootExecutionId);
    if (after !== undefined && read > after)
      return Promise.resolve({ status: DurableExecutionStatus.Cancelled });
    return Promise.resolve(
      this.states.get(tree.rootExecutionId) ?? { status: DurableExecutionStatus.Running },
    );
  }
  claimExecutionId() {
    return Promise.resolve(true);
  }
}

/** What a call sleeps once it marked a tree: its holders stop within a lease (`erase-holders.ts`). */
const HOLDERS_STOP = Array.from({ length: 30 }, () => 1000);

/** A clock a test steps by its sleeps. */
const steppedClock = () => {
  let at = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    step: (by: Milliseconds) => {
      at += by;
    },
    clock: {
      now: () => new Date(at),
      monotonicNow: () => at,
      sleep: (delay: Milliseconds) => {
        sleeps.push(delay);
        at += delay;
        return Promise.resolve();
      },
    },
  };
};

const seedTrees = async (backend: ActorBackend, owners: Record<string, string | undefined>) => {
  for (const [id, ownerId] of Object.entries(owners))
    await backend.leases.claimExecutionId({
      executionId: id,
      tenantId: "default",
      ...(ownerId === undefined ? {} : { ownerId, threadId: `thread-${id}` }),
    });
};

/** The lease store fails at one tree in a step of the erasure: the trees asked for, and the end of the failure. */
function failingAtTree(root: string) {
  const asked: string[] = [];
  const tell = (tree: { readonly rootExecutionId: string }): void => {
    asked.push(tree.rootExecutionId);
    if (tree.rootExecutionId === root) throw new Error("bad row");
  };
  return { asked, tell };
}

function failingCancel({ leases }: ActorBackend, root: string) {
  const { asked, tell } = failingAtTree(root);
  const real = leases.requestCancel.bind(leases);
  const spy = vi.spyOn(leases, "requestCancel").mockImplementation(async (tree, ...rest) => {
    tell(tree);
    return real(tree, ...rest);
  });
  return {
    asked,
    heal: () => {
      spy.mockRestore();
    },
  };
}

function failingMark({ leases }: ActorBackend, root: string) {
  const { asked, tell } = failingAtTree(root);
  const real = leases.markErased.bind(leases);
  // it throws at once, as the SQLite store does: a promise's `catch` alone would let it end the loop
  const spy = vi.spyOn(leases, "markErased").mockImplementation((tree) => {
    tell(tree);
    return real(tree);
  });
  return {
    asked,
    heal: () => {
      spy.mockRestore();
    },
  };
}

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the drain and the erasure of a request (%s)",
  (_name, make) => {
    it("cancels every live tree, waits for its undo one second at a time and erases after", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1", b: "u-1", c: "u-2" });
      const control = new Control();
      control.overAfter.set("a", 2);
      control.overAfter.set("b", 0);
      const { clock, sleeps } = steppedClock();
      const store = new Counting(5);
      const told: string[] = [];
      const report = await eraseDataIn(
        backend.surface({
          control,
          clock,
          stores: { first: store },
          onLateFailure: (text) => told.push(text),
        }),
        { ownerId: "u-1" },
      );
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.trees).toStrictEqual({ total: 2, cancelled: 2, notSelected: 0 });
      expect(report.unfinishedUndo).toStrictEqual([]);
      expect(report.stores).toStrictEqual({ first: reportOf(stored(5)) });
      expect(sleeps).toStrictEqual([1000, 1000, ...HOLDERS_STOP]);
      const bound = { endsWithin: seconds(1), onLateFailure: expect.any(Function) };
      expect(control.cancelled).toStrictEqual([
        {
          tenantId: "default",
          rootExecutionId: "a",
          threadId: "thread-a",
          ownerId: "u-1",
          ...bound,
        },
        {
          tenantId: "default",
          rootExecutionId: "b",
          threadId: "thread-b",
          ownerId: "u-1",
          ...bound,
        },
      ]);
      expect(told).toStrictEqual([]);
      control.cancelled[1]?.onLateFailure?.(new Error("bad row"));
      expect(told).toStrictEqual([
        "the end of execution b failed after its erasure went on: Error: bad row",
      ]);
      expect(store.seen[0]?.scope).toStrictEqual(owner("u-1"));
      expect(await store.seen[0]?.keys()).toStrictEqual({
        roots: ["a", "b"],
        threads: ["thread-a", "thread-b"],
      });
    });

    it("#1604: a tree another erasure marks erased between the page and its cancel is skipped, not cancelled, and the request completes", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1", b: "u-1" });
      const control = new Control();
      control.overAfter.set("a", 0);
      control.overAfter.set("b", 0);
      const { leases } = backend;
      const requestCancel = leases.requestCancel.bind(leases);
      vi.spyOn(leases, "requestCancel").mockImplementation(async (...args) => {
        const [tree] = args;
        // the overlapping erasure commits its mark first: the cancel's own write is refused for good
        if (tree.rootExecutionId === "a") await leases.markErased(tree);
        return requestCancel(...args);
      });

      const report = await eraseDataIn(
        backend.surface({
          control,
          clock: steppedClock().clock,
          stores: { first: new Counting(1) },
        }),
        { ownerId: "u-1" },
      );

      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.trees).toStrictEqual({ total: 2, cancelled: 1, notSelected: 0 });
      expect(control.cancelled.map((request) => request.rootExecutionId)).toStrictEqual(["b"]);
    });

    it("#1604: a tree already erased when its page is read is not asked for a cancel at all", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1", b: "u-1" });
      await backend.leases.markErased({ tenantId: "default", rootExecutionId: "a" });
      const control = new Control();
      control.overAfter.set("b", 0);
      const asked = vi.spyOn(backend.leases, "requestCancel");

      const report = await eraseDataIn(
        backend.surface({
          control,
          clock: steppedClock().clock,
          stores: { first: new Counting(1) },
        }),
        { ownerId: "u-1" },
      );

      expect(report.status).toBe(EraseStatus.Completed);
      expect(asked.mock.calls.map(([tree]) => tree.rootExecutionId)).toStrictEqual(["b"]);
      expect(control.cancelled.map((request) => request.rootExecutionId)).toStrictEqual(["b"]);
    });

    it("#1604: any other failure of a tree's cancel mark still fails the request", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      vi.spyOn(backend.leases, "requestCancel").mockRejectedValue(
        new Error("the database is down"),
      );

      await expect(
        eraseDataIn(
          backend.surface({
            control: new Control(),
            clock: steppedClock().clock,
            stores: { first: new Counting(1) },
          }),
          { ownerId: "u-1" },
        ),
      ).rejects.toThrow("the database is down");
    });

    it.each([
      ["cancelled", failingCancel],
      ["marked erased", failingMark],
    ] as const)(
      "one tree that cannot be %s keeps no other from its turn, fails the request by name, and is tried again",
      async (_what, failingAt) => {
        const backend = make();
        await seedTrees(backend, { a: "u-1", b: "u-1", c: "u-1" });
        const control = new Control();
        for (const id of ["a", "b", "c"]) control.overAfter.set(id, 0);
        const { asked, heal } = failingAt(backend, "b");
        const store = new Counting(1);
        const { clock, step } = steppedClock();
        const surface = backend.surface({
          ...{ control, clock, stores: { store }, newJobId: () => "one-bad" },
        });

        const refused: unknown = await eraseDataIn(surface, { ownerId: "u-1" }).catch(
          (error: unknown) => error,
        );

        expect(refused).toBeInstanceOf(ErasureTreesFailedError);
        expect(refused).toMatchObject({
          code: "erasure.trees-failed",
          jobId: "one-bad",
          executionIds: ["b"],
          cause: new Error("bad row"),
        });
        expect(asked.slice(0, 3)).toStrictEqual(["a", "b", "c"]);
        // only the failed tree is tried again
        expect(asked.slice(3).filter((root) => root !== "b")).toStrictEqual([]);
        // nothing is reported as erased, and nothing was: the store erases by owner, the failed tree's rows with the others
        expect(store.calls).toBe(0);
        const [job] = await backend.leases.unfinishedErasures(5);
        expect(job?.jobId).toBe("one-bad");

        heal();
        await backend.clock.advance(minutes(2));
        // erased at this look, and completed by one a minute later: its holders have stopped by then
        expect(await swept(surface)).toBe(0);
        expect(store.calls).toBe(1);
        expect((await erasureStatusIn(surface, "one-bad"))?.status).toBe(EraseStatus.Running);
        step(minutes(1));
        expect(await swept(surface)).toBe(1);
        expect(store.calls).toBe(1);
        expect((await erasureStatusIn(surface, "one-bad"))?.status).toBe(EraseStatus.Completed);
      },
    );

    it("a tree whose cancel failed is named by the request's status, and abandonUndo erases it with its undo unknown", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1", b: "u-1" });
      const control = new Control();
      control.overAfter.set("a", 0);
      const cancel = control.cancelExecution.bind(control);
      control.cancelExecution = (request) =>
        request.rootExecutionId === "b" ? Promise.reject(new Error("bad row")) : cancel(request);
      const store = new Counting(1);
      const { clock, sleeps } = steppedClock();
      const surface = backend.surface({ control, clock, stores: { store } });

      await expect(eraseDataIn(surface, { ownerId: "u-1" })).rejects.toThrow(
        /^1 execution\(s\) of request job-\d+ failed \(b\): it is not finished and its block stays — bad row$/,
      );
      // told to stop again every second, to the end of the default drain
      expect(sleeps).toHaveLength(30);
      const [job] = await backend.leases.unfinishedErasures(5);
      expect(await erasureStatusIn(surface, job?.jobId ?? "")).toMatchObject({
        status: EraseStatus.BlockedByUndo,
        unfinishedUndo: ["b"],
      });

      // the runner lease was given back: the operator's next command runs at once
      const report = await eraseDataIn(surface, { ownerId: "u-1" }, { abandonUndo: true });
      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: ["b"] });
      expect(store.calls).toBe(1);
      const { items } = await backend.leases.treesOfScope(owner("u-1"), { limit: 5 });
      expect(items.map((tree) => tree.isErased)).toStrictEqual([true, true]);
    });

    it("a state that cannot be read is read again until the drain's end, and only then fails the request", async () => {
      for (const failures of [1, 100]) {
        const backend = make();
        await seedTrees(backend, { a: "u-1" });
        const control = new Control();
        control.overAfter.set("a", 0);
        const read = control.executionStateOf.bind(control);
        let reads = 0;
        control.executionStateOf = (tree) =>
          (reads += 1) <= failures ? Promise.reject(new Error("read down")) : read(tree);
        const { clock, sleeps } = steppedClock();
        const asked = eraseDataIn(
          backend.surface({ control, clock, stores: {} }),
          { ownerId: "u-1" },
          { undoDrainTimeout: seconds(3) },
        );
        if (failures === 1) expect((await asked).status).toBe(EraseStatus.Completed);
        else await expect(asked).rejects.toBeInstanceOf(ErasureTreesFailedError);
        // one look more and the lease of the holders, or the whole drain
        expect(sleeps).toHaveLength(failures === 1 ? 1 + HOLDERS_STOP.length : 3);
      }
    });

    it("a tree that never started is not counted as cancelled live", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      control.states.set("a", { status: DurableExecutionStatus.NotStarted });
      control.cancelExecution = () => Promise.resolve(ExecutionCancelOutcome.AwaitingStart);
      const report = await eraseDataIn(backend.surface({ control, stores: {} }), {
        ownerId: "u-1",
      });
      expect(report.trees).toStrictEqual({ total: 1, cancelled: 0, notSelected: 0 });
    });

    it("a tree with no thread is cancelled as one, never under an empty thread id", async () => {
      const backend = make();
      await seedTrees(backend, { bare: undefined });
      const control = new Control();
      const { clock } = steppedClock();
      await eraseDataIn(
        backend.surface({ control, clock, stores: {} }),
        {},
        { undoDrainTimeout: 0 as Milliseconds },
      );
      expect(control.cancelled).toStrictEqual([
        {
          tenantId: "default",
          rootExecutionId: "bare",
          threadId: undefined,
          ownerId: undefined,
          endsWithin: seconds(1),
          onLateFailure: expect.any(Function),
        },
      ]);
    });

    it.each([
      [DurableExecutionStatus.NotStarted, false],
      [DurableExecutionStatus.Finished, false],
      [DurableExecutionStatus.Failed, false],
      [DurableExecutionStatus.Cancelled, false],
      [DurableExecutionStatus.Stopped, false],
      [DurableExecutionStatus.Running, true],
      [DurableExecutionStatus.Paused, true],
    ] as const)("a tree that is %s is live: %s", async (status, isLive) => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      control.states.set("a", statusState(status));
      const { clock } = steppedClock();
      const report = await eraseDataIn(
        backend.surface({ control, clock, stores: {} }),
        { ownerId: "u-1" },
        { undoDrainTimeout: 0 as Milliseconds },
      );
      expect(report.unfinishedUndo).toStrictEqual(isLive ? ["a"] : []);
      expect(report.status).toBe(isLive ? EraseStatus.BlockedByUndo : EraseStatus.Completed);
    });

    it("an undo that does not drain blocks the request for the default 30 seconds, then reports it and erases nothing", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      const { clock, sleeps } = steppedClock();
      const store = new Counting(1);
      const report = await eraseDataIn(
        backend.surface({ control, clock, stores: { first: store } }),
        {
          ownerId: "u-1",
        },
      );
      expect(report.status).toBe(EraseStatus.BlockedByUndo);
      expect(report.unfinishedUndo).toStrictEqual(["a"]);
      expect(report.trees).toStrictEqual({ total: 1, cancelled: 1, notSelected: 0 });
      expect(report.stores).toStrictEqual({});
      expect(sleeps).toHaveLength(30);
      expect(store.calls).toBe(0);
      const again = await erasureStatusIn(backend.surface({ control }), report.jobId);
      expect(again?.status).toBe(EraseStatus.BlockedByUndo);
      expect(again?.unfinishedUndo).toStrictEqual(["a"]);
    });

    it("waits only as long as undoDrainTimeout says: no sleep past its end", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      const { clock, sleeps } = steppedClock();
      await eraseDataIn(
        backend.surface({ control, clock, stores: {} }),
        { ownerId: "u-1" },
        { undoDrainTimeout: seconds(3) },
      );
      expect(sleeps).toStrictEqual([1000, 1000, 1000]);
    });

    it("goes on past an undo that never drains when abandonUndo is given, and lists it", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      const { clock } = steppedClock();
      const store = new Counting(2);
      const report = await eraseDataIn(
        backend.surface({ control, clock, stores: { first: store } }),
        { ownerId: "u-1" },
        { abandonUndo: true, undoDrainTimeout: seconds(2) },
      );
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.unfinishedUndo).toStrictEqual(["a"]);
      expect(store.calls).toBe(1);
    });

    it("keeps the options in the job as the sweep will read them", async () => {
      const backend = make();
      let opened = "";
      const surface = backend.surface({ stores: {}, newJobId: () => (opened = "job-options") });
      await eraseDataIn(surface, {}, { abandonUndo: true, undoDrainTimeout: seconds(7) });
      expect((await backend.leases.erasureJobOf(opened))?.options).toBe(
        '{"abandonUndo":true,"undoDrainTimeout":7000}',
      );
      const second = backend.surface({ stores: {}, newJobId: () => (opened = "job-plain") });
      await eraseDataIn(second, { tenantId: "t-2" });
      expect((await backend.leases.erasureJobOf(opened))?.options).toBe('{"abandonUndo":false}');
    });

    it("a tree already erased is not cancelled again", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      control.overAfter.set("a", 0);
      control.overAfter.set("b", 0);
      const { clock } = steppedClock();
      const surface = backend.surface({ control, clock, stores: {} });
      await eraseDataIn(surface, { ownerId: "u-1" }, { undoDrainTimeout: 0 as Milliseconds });
      await seedTrees(backend, { b: "u-2" });
      const report = await eraseDataIn(surface, {}, { undoDrainTimeout: 0 as Milliseconds });
      expect(control.cancelled.map((one) => one.rootExecutionId)).toStrictEqual(["a", "b"]);
      expect(report.trees).toStrictEqual({ total: 2, cancelled: 1, notSelected: 0 });
      expect(report.status).toBe(EraseStatus.Completed);
    });

    it("a dry run reports what is reached under no job id, opens nothing and streams the manifest", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1", b: "u-2" });
      const told: string[] = [];
      const report = await eraseDataIn(
        backend.surface({ stores: {} }),
        { ownerId: "u-1" },
        {
          dryRun: true,
          provenanceManifest: (entry) => {
            told.push(`${entry.kind}:${entry.id}`);
          },
        },
      );
      expect(report.jobId).toBe("");
      expect(report.status).toBe(EraseStatus.DryRun);
      expect(report.trees).toStrictEqual({ total: 1, cancelled: 0, notSelected: 0 });
      expect(report.stores).toStrictEqual({});
      expect(report.kept).toStrictEqual([]);
      expect(told).toStrictEqual(["execution:a", "thread:thread-a"]);
      expect(await backend.leases.unfinishedErasures(10)).toStrictEqual([]);
    });

    it("streams the manifest of a real request before it is opened, and a sink that fails leaves no job", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const told: string[] = [];
      const surface = backend.surface({ stores: {} });
      await eraseDataIn(
        surface,
        { ownerId: "u-1" },
        {
          provenanceManifest: (entry) => {
            told.push(entry.id);
          },
        },
      );
      expect(told).toStrictEqual(["a", "thread-a"]);
      const other = make();
      await seedTrees(other, { a: "u-1" });
      await expect(
        eraseDataIn(
          other.surface({ stores: {} }),
          { ownerId: "u-1" },
          {
            provenanceManifest: () => {
              throw new Error("sink down");
            },
          },
        ),
      ).rejects.toThrow("sink down");
      expect(await other.leases.unfinishedErasures(10)).toStrictEqual([]);
    });

    it("saves the progress after each store and a runner that comes back skips the stores that are done", async () => {
      const backend = make();
      const first = new Counting(1);
      const second = new Counting(2, new Error("second is down"));
      const surface = backend.surface({ stores: { first, second } });
      await expect(eraseDataIn(surface, {})).rejects.toThrow("second is down");
      const [job] = await backend.leases.unfinishedErasures(10);
      expect(job?.status).toBe(ErasureStatus.Erasing);
      expect(progressOf(job?.state ?? "")).toMatchObject({
        stores: { first: reportOf(stored(1)) },
      });
      const healed = new Counting(2);
      await backend.clock.advance(minutes(2));
      const taken = await swept(backend.surface({ stores: { first, second: healed } }), {
        failed: new Map(),
        onFailure: () => undefined,
      });
      expect(taken).toBe(1);
      expect(first.calls).toBe(1);
      expect(healed.calls).toBe(1);
      const done = await erasureStatusIn(backend.surface(), job?.jobId ?? "");
      expect(done?.status).toBe(EraseStatus.Completed);
      expect(Object.keys(done?.stores ?? {})).toStrictEqual(["first", "second"]);
    });

    it("#1400: a store with a record it cannot read holds no other back: they are erased, the request fails with every record named and stays unfinished", async () => {
      const backend = make();
      await seedTrees(backend, { "run-1": "u-1" });
      const spoilt = (id: string) =>
        new StoreError.UnreadableRecord({ record: "file", ids: `key ${id}`, fields: "(the text)" });
      const files = new Counting(1, spoilt("files/a"));
      const rows = new Counting(2);
      const more = new Counting(3, spoilt("files/b"));
      const last = new Counting(4);
      const stores = { files, rows, more, last };
      const kb = new Recording();
      const rags = [{ name: "kb", scope: RagScope.Tenant, source: kb }];
      const surface = backend.surface({ stores, rags });

      const failure: unknown = await eraseDataIn(surface, {}).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
      expect(String(failure)).toContain("key files/a, key files/b");
      expect([files, rows, more, last].map(({ calls }) => calls)).toStrictEqual([1, 1, 1, 1]);
      expect(kb.deleted).toHaveLength(1);
      const [job] = await backend.leases.unfinishedErasures(10);
      expect(job?.status).toBe(ErasureStatus.Erasing);
      expect(Object.keys(progressOf(job?.state ?? "").stores)).toStrictEqual([
        "rows",
        "last",
        "rag:kb",
      ]);
      // still there at the next look: still not completed, and nothing done is done again
      await backend.clock.advance(minutes(2));
      const told: string[] = [];
      const sweep = () =>
        swept(surface, { failed: new Map(), onFailure: (text) => told.push(text) });
      expect(await sweep()).toBe(0);
      expect(told.join("")).toContain("key files/a, key files/b");
      expect([files, rows, more, last].map(({ calls }) => calls)).toStrictEqual([2, 1, 2, 1]);

      // the operator removed the two objects
      await backend.clock.advance(minutes(2));
      const healed = backend.surface({
        stores: { ...stores, files: new Counting(1), more: new Counting(3) },
        rags,
      });
      expect(await swept(healed, { failed: new Map(), onFailure: () => undefined })).toBe(1);
      const done = await erasureStatusIn(backend.surface(), job?.jobId ?? "");
      expect(done?.status).toBe(EraseStatus.Completed);
      expect(kb.deleted).toHaveLength(1);
    });

    it("a request that meets an unreadable record keeps when its trees were marked over every retry, and completes once the record is readable", async () => {
      const backend = make();
      await seedTrees(backend, { "run-1": "u-1" });
      const files = new Counting(
        1,
        new StoreError.UnreadableRecord({
          record: "file",
          ids: "key files/a",
          fields: "(the text)",
        }),
      );
      const rows = new Counting(2);
      const marked = backend.clock.now().getTime();

      await expect(
        eraseDataIn(backend.surface({ stores: { files, rows } }), {}),
      ).rejects.toBeInstanceOf(StoreError.UnreadableRecord);

      const [job] = await backend.leases.unfinishedErasures(10);
      const saved = progressOf(job?.state ?? "");
      expect(Object.keys(saved.stores)).toStrictEqual(["rows"]);
      expect(saved.markedAt).toBe(marked);

      // still unreadable at the next look, which marks nothing new: the time stays
      await backend.clock.advance(minutes(2));
      const jobId = job?.jobId ?? "";
      expect(await swept(backend.surface({ stores: { files, rows } }))).toBe(0);
      const again = (await backend.leases.erasureJobOf(jobId))?.state ?? "";
      expect([files.calls, progressOf(again).markedAt]).toStrictEqual([2, marked]);

      await backend.clock.advance(minutes(2));
      const stores = { files: new Counting(1), rows };
      expect(await swept(backend.surface({ stores }))).toBe(1);

      expect((await erasureStatusIn(backend.surface(), jobId))?.status).toBe(EraseStatus.Completed);
      expect(rows.calls).toBe(1);
    });

    it.each([undefined, null])(
      "#1400: a store that answers %s is no store erased: the request fails, names it and stays unfinished",
      async (nothing) => {
        const backend = make();
        const before = new Counting(1);
        // an adapter in plain JavaScript that forgot its `return`: its type does not say so
        const silent = { eraseData: vi.fn(() => Promise.resolve(nothing)) };
        const surface = backend.surface({ stores: { before, silent } });

        const failure: unknown = await eraseDataIn(surface, {}).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(ErasureError);
        expect(String(failure)).toContain("the silent store");
        expect(String(failure)).toContain("eraseData");
        const [job] = await backend.leases.unfinishedErasures(10);
        expect(job?.status).toBe(ErasureStatus.Erasing);
        expect(Object.keys(progressOf(job?.state ?? "").stores)).toStrictEqual(["before"]);
        // the next look asks it again, and is told the same: never recorded as completed
        await backend.clock.advance(minutes(2));
        const told: string[] = [];
        const state = { failed: new Map(), onFailure: (text: string) => told.push(text) };
        expect(await swept(surface, state)).toBe(0);
        expect(told.join("")).toContain("the silent store");
        expect(silent.eraseData).toHaveBeenCalledTimes(2);
        expect(before.calls).toBe(1);
      },
    );

    it("#1400: any other failure still stops the request at its store", async () => {
      const backend = make();
      const down = new Counting(1, new Error("the store is down"));
      const after = new Counting(2);

      await expect(eraseDataIn(backend.surface({ stores: { down, after } }), {})).rejects.toThrow(
        "the store is down",
      );

      expect(after.calls).toBe(0);
    });

    it("a request taken over while it runs is told so, never reported as its own", async () => {
      const backend = make();
      const store = {
        eraseData: async (): Promise<StoreErasure> => {
          await backend.clock.advance(minutes(2));
          await backend.leases.claimErasure("job-stolen", seconds(60));
          return stored(1);
        },
      };
      await expect(
        eraseDataIn(backend.surface({ stores: { store }, newJobId: () => "job-stolen" }), {}),
      ).rejects.toThrow("another instance took this erasure over: call it again for its report");
    });

    it("says another instance runs a request whose runner holds it", async () => {
      const backend = make();
      const open = await backend.leases.openErasure({
        jobId: "held",
        selector: tenantScope,
        options: "{}",
      });
      await backend.leases.claimErasure("held", seconds(60));
      const report = await eraseDataIn(backend.surface({ stores: {}, newJobId: () => "held" }), {});
      expect(open.jobId).toBe("held");
      expect(report.status).toBe(EraseStatus.Running);
      expect(report.jobId).toBe("held");
    });
  },
);

const statusState = (status: DurableExecutionStatus): DurableExecutionState => {
  switch (status) {
    case DurableExecutionStatus.Paused:
      return { status, pending: [] };
    case DurableExecutionStatus.Finished:
      return { status, finish: "f", output: null, spentUsd: usd(0) };
    case DurableExecutionStatus.Failed:
      return { status, reason: "r" };
    case DurableExecutionStatus.NotStarted:
    case DurableExecutionStatus.Running:
    case DurableExecutionStatus.Cancelled:
    case DurableExecutionStatus.Stopped:
      return { status };
  }
};

function failed(): never {
  throw new Error("expected a backend");
}

describe("#1471: the options a job keeps", () => {
  it("reads abandonUndo as true only when it is true, and the timeout only as a number", () => {
    expect(optionsOfJob('{"abandonUndo":true,"undoDrainTimeout":5}')).toStrictEqual({
      abandonUndo: true,
      undoDrainTimeout: 5,
    });
    expect(optionsOfJob('{"abandonUndo":"true"}')).toStrictEqual({ abandonUndo: false });
    expect(optionsOfJob('{"undoDrainTimeout":"5"}')).toStrictEqual({ abandonUndo: false });
    expect(optionsOfJob("{}")).toStrictEqual({ abandonUndo: false });
  });

  it("anything unreadable is the default: no abandoned undo", () => {
    expect(optionsOfJob("not json")).toStrictEqual({});
    expect(optionsOfJob("null")).toStrictEqual({});
    expect(optionsOfJob("5")).toStrictEqual({});
    expect(optionsOfJob('"text"')).toStrictEqual({});
  });
});

describe("#1471: what a progress record and a stored report are read back as", () => {
  const progress = { cancelled: 1, stores: {}, unfinishedUndo: ["r"] };
  it.each([
    ["a number of cancels, stores and undos", progress, true],
    ["a cancel count that is no number", { ...progress, cancelled: "1" }, false],
    ["stores that are no object", { ...progress, stores: null }, false],
    ["no stores", { cancelled: 1, unfinishedUndo: [] }, false],
    ["undos that are no list", { ...progress, unfinishedUndo: "r" }, false],
    ["no undos", { cancelled: 1, stores: {} }, false],
  ])("%s: kept as it is: %s", (_what, value, isKept) => {
    const read = progressOf(JSON.stringify(value));
    expect(read === EMPTY).toBe(!isKept);
    if (isKept) expect(read).toStrictEqual(value);
  });

  it("a text that is no JSON, or no object, is the empty progress", () => {
    for (const text of ["{oops", "null", "[]", "5", '"stores"'])
      expect(progressOf(text)).toBe(EMPTY);
  });
});

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the final report a job keeps (%s)",
  (_name, make) => {
    const final = (over: Record<string, unknown>) =>
      JSON.stringify({
        ...reported(
          tenantScope,
          { jobId: "stored-elsewhere", status: EraseStatus.Completed },
          { progress: EMPTY, census: censusOf({ total: 9 }), kept: [] },
        ),
        ...over,
      });
    const statusAfter = async (text: string) => {
      const backend = make();
      await backend.leases.openErasure({ jobId: "j-1", selector: tenantScope, options: "{}" });
      const claimed = await backend.leases.claimErasure("j-1", seconds(60));
      await backend.leases.finishErasure(claimed ?? failed(), text);
      return erasureStatusIn(backend.surface(), "j-1");
    };

    it("is given as stored when it is a whole report", async () => {
      expect((await statusAfter(final({})))?.jobId).toBe("stored-elsewhere");
    });

    it.each([
      ["a job id that is no text", { jobId: 5 }],
      ["a status that is no text", { status: 5 }],
      ["a selector that is no object", { selector: "x" }],
      ["trees that are no object", { trees: null }],
      ["stores that are no object", { stores: 7 }],
      ["a kept list that is no list", { kept: {} }],
      ["an undo list that is no list", { unfinishedUndo: "r" }],
    ])("is not given as stored with %s: the job's own progress is", async (_what, over) => {
      const read = await statusAfter(final(over));
      expect(read?.jobId).toBe("j-1");
      expect(read?.status).toBe(EraseStatus.Completed);
    });
  },
);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the status and the cancel of a request (%s)",
  (_name, make) => {
    const open = (backend: ActorBackend, jobId: string, scope: ErasureScope = tenantScope) =>
      backend.leases.openErasure({ jobId, selector: scope, options: "{}" });

    it("an unknown request has no status and cannot be called off", async () => {
      const backend = make();
      expect(await erasureStatusIn(backend.surface(), "nobody")).toBeUndefined();
      await expect(cancelErasureIn(backend.surface(), "nobody")).rejects.toMatchObject({
        code: "erasure.unknown-job",
        message: "no erasure request has this id",
      });
    });

    it("a request nobody ran is running, one blocked on undos is blocked, a called-off one is cancelled", async () => {
      const backend = make();
      const surface = backend.surface();
      const job = await open(backend, "j-1");
      expect((await erasureStatusIn(surface, "j-1"))?.status).toBe(EraseStatus.Running);
      const claimed = await backend.leases.claimErasure("j-1", seconds(60));
      const progress: Progress = { cancelled: 1, stores: {}, unfinishedUndo: ["r-1"] };
      await backend.leases.saveErasureState(
        claimed ?? job,
        { status: ErasureStatus.Blocked, state: JSON.stringify(progress) },
        seconds(60),
      );
      const blocked = await erasureStatusIn(surface, "j-1");
      expect(blocked?.status).toBe(EraseStatus.BlockedByUndo);
      expect(blocked?.unfinishedUndo).toStrictEqual(["r-1"]);
      expect(blocked?.trees.cancelled).toBe(1);
      await backend.leases.saveErasureState(
        claimed ?? job,
        { status: ErasureStatus.Erasing, state: JSON.stringify(progress) },
        seconds(60),
      );
      expect((await erasureStatusIn(surface, "j-1"))?.status).toBe(EraseStatus.Running);
      const second = await open(backend, "j-2", owner("u-1"));
      const called = await cancelErasureIn(surface, second.jobId);
      expect(called.status).toBe(EraseStatus.Cancelled);
      expect(called.selector).toStrictEqual({ tenantId: "default", ownerId: "u-1" });
      expect((await erasureStatusIn(surface, "j-2"))?.status).toBe(EraseStatus.Cancelled);
      expect((await cancelErasureIn(surface, "j-2")).status).toBe(EraseStatus.Cancelled);
    });

    it("a blocked request with nothing left to undo is still running", async () => {
      const backend = make();
      await open(backend, "j-3");
      const claimed = await backend.leases.claimErasure("j-3", seconds(60));
      await backend.leases.saveErasureState(
        claimed ?? failed(),
        { status: ErasureStatus.Blocked, state: JSON.stringify(EMPTY) },
        seconds(60),
      );
      expect((await erasureStatusIn(backend.surface(), "j-3"))?.status).toBe(EraseStatus.Running);
    });

    it("a completed request gives its final report as it was kept, and its progress when the text is no report", async () => {
      const backend = make();
      const surface = backend.surface();
      const final: EraseReport = reported(
        tenantScope,
        { jobId: "j-4", status: EraseStatus.Completed },
        { progress: EMPTY, census: censusOf({ total: 9 }), kept: [] },
      );
      for (const [jobId, text] of [
        ["j-4", JSON.stringify(final)],
        ["j-5", "not json"],
        ["j-6", "null"],
        ["j-7", '{"stores":{}}'],
        ["j-8", "7"],
      ] as const) {
        await open(backend, jobId, { kind: ErasureKind.Tenant, tenantId: `tenant-${jobId}` });
        const claimed = await backend.leases.claimErasure(jobId, seconds(60));
        await backend.leases.finishErasure(claimed ?? failed(), text);
      }
      expect(await erasureStatusIn(surface, "j-4")).toStrictEqual(final);
      for (const jobId of ["j-5", "j-6", "j-7", "j-8"]) {
        const report = await erasureStatusIn(surface, jobId);
        expect(report?.status).toBe(EraseStatus.Completed);
        expect(report?.jobId).toBe(jobId);
        expect(report?.selector).toStrictEqual({ tenantId: `tenant-${jobId}` });
      }
    });

    it("a request in phase 2 or done is not called off, and says which", async () => {
      const backend = make();
      const surface = backend.surface();
      await open(backend, "j-9");
      const claimed = await backend.leases.claimErasure("j-9", seconds(60));
      await backend.leases.saveErasureState(
        claimed ?? failed(),
        { status: ErasureStatus.Erasing, state: JSON.stringify(EMPTY) },
        seconds(60),
      );
      const err = await cancelErasureIn(surface, "j-9").catch((error: unknown) => error);
      expect(err).toMatchObject({
        code: "erasure.cannot-cancel",
        message:
          "this request is erasing: only a request still in phase 1 (blocked) is called off — erased_at is irreversible",
      });
    });
  },
);

/** A store that keeps a write-ahead log: says whether it is clean on its n-th scrub. */
const scrubbing = (file: string, cleanOn: number) => {
  const state = { calls: 0 };
  return {
    state,
    store: {
      scrubStorage: () => {
        state.calls += 1;
        return Promise.resolve({ file, isClean: state.calls >= cleanOn });
      },
    },
  };
};

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the scrub before an erasure completes (%s)",
  (_name, make) => {
    it("asks every store and every try for one request with one object, and another request with its own", async () => {
      const asked: unknown[] = [];
      const store = (cleanOn: number) => {
        let calls = 0;
        return {
          scrubStorage: (given?: { readonly erasure: object }) => {
            asked.push(given?.erasure);
            calls += 1;
            return Promise.resolve({ file: "/data/x.db", isClean: calls >= cleanOn });
          },
        };
      };
      const surface = make().surface({
        clock: steppedClock().clock,
        stores: { one: store(1), two: store(2) },
      });
      await residueOf(surface);
      await residueOf(surface);
      const [first, , , next] = asked;
      expect(first).toBeTypeOf("object");
      expect(asked.map((erasure) => erasure === first)).toStrictEqual([
        true,
        true,
        true,
        false,
        false,
      ]);
      expect(asked[4]).toBe(next);
    });

    it("tries a store again after 100 ms until it is clean, and never past five tries", async () => {
      const backend = make();
      const { clock, sleeps } = steppedClock();
      const clean = scrubbing("/data/clean.db", 3);
      const stuck = scrubbing("/data/stuck.db", 99);
      const done = scrubbing("/data/done.db", 1);
      const files = await residueOf(
        backend.surface({
          clock,
          stores: { clean: clean.store, stuck: stuck.store, done: done.store },
        }),
      );
      expect(files).toStrictEqual([{ file: "/data/stuck.db" }]);
      expect(clean.state.calls).toBe(3);
      expect(done.state.calls).toBe(1);
      expect(stuck.state.calls).toBe(5);
      expect(sleeps).toStrictEqual([100, 100, 100, 100]);
    });

    it("names each unclean file once, sorted, and forgets one that cleaned on a later try", async () => {
      const backend = make();
      const { clock } = steppedClock();
      const b = scrubbing("/data/b.db", 99);
      const a = scrubbing("/data/a.db", 99);
      const shared = scrubbing("/data/b.db", 99);
      const later = scrubbing("/data/z.db", 2);
      const files = await residueOf(
        backend.surface({
          clock,
          stores: { b: b.store, a: a.store, shared: shared.store, later: later.store },
        }),
      );
      expect(files).toStrictEqual([{ file: "/data/a.db" }, { file: "/data/b.db" }]);
    });

    it("a store that needs no scrub gives no residue and no wait", async () => {
      const backend = make();
      const { clock, sleeps } = steppedClock();
      expect(await residueOf(backend.surface({ clock, stores: { plain: {} } }))).toStrictEqual([]);
      expect(sleeps).toStrictEqual([]);
    });

    it("completes plain with no residue, and with residue names the files in the report", () => {
      const base: EraseReport = reported(
        tenantScope,
        { jobId: "j", status: EraseStatus.Completed },
        { progress: EMPTY, census: censusOf(), kept: [] },
      );
      expect(withResidue(base, [])).toBe(base);
      const marked = withResidue(base, [{ file: "/a.db" }, { file: "/b.db" }]);
      expect(marked.status).toBe(EraseStatus.CompletedWithResidue);
      expect(marked.residue).toStrictEqual(["/a.db", "/b.db"]);
      expect(marked.notices).toStrictEqual([
        "the write-ahead log of /a.db, /b.db could not be truncated (another connection holds it): an erased value may remain in the log until it is checkpointed — run PRAGMA wal_checkpoint(TRUNCATE) on the file once its readers are closed",
      ]);
      const blocked: EraseReport = { ...base, status: EraseStatus.BlockedByUndo };
      expect(withResidue(blocked, [{ file: "/a.db" }])).toBe(blocked);
    });

    it("names a file that was not rewritten with the reason, beside one whose log is held", async () => {
      const { clock } = steppedClock();
      const full = {
        scrubStorage: () =>
          Promise.resolve({ file: "/full.db", isClean: false, rewriteProblem: "disk is full" }),
      };
      const held = scrubbing("/held.db", 99);
      const residue = await residueOf(
        make().surface({ clock, stores: { full, held: held.store } }),
      );
      const report = withResidue(
        reported(
          tenantScope,
          { jobId: "j", status: EraseStatus.Completed },
          { progress: EMPTY, census: censusOf(), kept: [] },
        ),
        residue,
      );
      expect(report.residue).toStrictEqual(["/full.db", "/held.db"]);
      expect(report.notices).toStrictEqual([
        "the write-ahead log of /held.db could not be truncated (another connection holds it): an erased value may remain in the log until it is checkpointed — run PRAGMA wal_checkpoint(TRUNCATE) on the file once its readers are closed",
        "/full.db was not rewritten (disk is full): bytes of an erased value may remain in its unused space — the next retention sweep tries again; or run VACUUM and then PRAGMA wal_checkpoint(TRUNCATE) on the file while nobody uses it",
      ]);

      const rewriteOnly = withResidue(
        reported(
          tenantScope,
          { jobId: "j2", status: EraseStatus.Completed },
          { progress: EMPTY, census: censusOf(), kept: [] },
        ),
        [{ file: "/full.db", rewriteProblem: "disk is full" }],
      );
      expect(rewriteOnly.notices).toHaveLength(1);
      expect(rewriteOnly.notices[0]).toContain("/full.db was not rewritten");
    });
  },
);

it("#1400: a request's failed trees are named by its message, ten at most", () => {
  const exactTen = new Map(Array.from({ length: 10 }, (_, n) => [`r${String(n)}`, new Error("x")]));
  const tenError = new ErasureTreesFailedError(exactTen, { jobId: "j", step: ErasureStep.Mark });
  expect(tenError.message).toContain("(r0, r1, r2, r3, r4, r5, r6, r7, r8, r9):");

  const failed = new Map(Array.from({ length: 11 }, (_, n) => [`r${String(n)}`, new Error("x")]));

  const error = new ErasureTreesFailedError(failed, { jobId: "j", step: ErasureStep.Mark });

  expect(error.executionIds).toHaveLength(11);
  expect(error.shownIds).toStrictEqual(error.executionIds.slice(0, 10));
  expect(error.message).toContain("(r0, r1, r2, r3, r4, r5, r6, r7, r8, r9, …)");
});

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the recovery sweep of unfinished requests (%s)",
  (_name, make) => {
    it("tells a job it could not finish once, leaves it for five minutes and tries it again then", async () => {
      const backend = make();
      const broken = new Counting(1, new Error("store down"));
      const surface = backend.surface({ stores: { broken } });
      await backend.leases.openErasure({ jobId: "job-x", selector: tenantScope, options: "{}" });
      const left: string[][] = [];
      const told: string[] = [];
      const abouts: (readonly string[] | undefined)[] = [];
      const state = {
        failed: new Map(),
        onFailure: (text: string, about?: readonly string[]) => {
          told.push(text);
          abouts.push(about);
        },
        // #786: a job that failed is kept as refused, each time it was tried
        onLeft: ({ jobId }: { readonly jobId: string }, { reason }: ErasureLeft) => {
          left.push([jobId, reason]);
          return Promise.resolve();
        },
      };
      expect(await swept(surface, state)).toBe(0);
      expect(told).toStrictEqual(["recovery could not finish erasure job-x: Error: store down"]);
      expect(abouts[0]).toStrictEqual(["erasure job-x: Error: store down"]);
      expect(broken.calls).toBe(1);
      expect(await swept(surface, state)).toBe(0);
      expect(broken.calls).toBe(1);
      await backend.clock.advance("299999ms");
      await swept(surface, state);
      expect(broken.calls).toBe(1);
      await backend.clock.advance("1ms");
      await swept(surface, state);
      expect(broken.calls).toBe(2);
      expect(told).toHaveLength(2);
      expect(left).toStrictEqual([
        ["job-x", "failed"],
        ["job-x", "failed"],
      ]);
    });

    it("asks again past the jobs it is leaving: a failing page never holds the next ones back", async () => {
      const backend = make();
      const broken = new Counting(1, new Error("down"));
      for (let i = 0; i < 22; i += 1)
        await backend.leases.openErasure({
          jobId: `job-${String(i).padStart(2, "0")}`,
          selector: { kind: ErasureKind.Tenant, tenantId: `tenant-${String(i)}` },
          options: "{}",
        });
      const told: string[] = [];
      const taken = await swept(backend.surface({ stores: { broken } }), {
        failed: new Map(),
        onFailure: (text) => told.push(text),
      });
      expect(taken).toBe(0);
      expect(told).toHaveLength(22);
      expect(broken.calls).toBe(22);
    });

    it("takes every unfinished job, a page at a time, and counts the ones it finished", async () => {
      const backend = make();
      const store = new Counting(1);
      for (let i = 0; i < 25; i += 1)
        await backend.leases.openErasure({
          jobId: `job-${String(i).padStart(2, "0")}`,
          selector: { kind: ErasureKind.Tenant, tenantId: `tenant-${String(i)}` },
          options: "{}",
        });
      const taken = await swept(backend.surface({ stores: { store } }), {
        failed: new Map(),
        onFailure: () => undefined,
      });
      expect(taken).toBe(25);
      expect(store.calls).toBe(25);
      expect(await backend.leases.unfinishedErasures(50)).toStrictEqual([]);
    });

    it("finishes with the options the job was opened with: its undo abandoned once its time has passed, and no wait in a look", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      const { clock, sleeps, step } = steppedClock();
      await backend.leases.openErasure({
        jobId: "job-abandon",
        selector: { kind: ErasureKind.Tenant, tenantId: "default" },
        options: '{"abandonUndo":true,"undoDrainTimeout":60000}',
      });
      const store = new Counting(1);
      const surface = backend.surface({ control, clock, stores: { store } });
      expect(await swept(surface)).toBe(1);
      expect((await erasureStatusIn(surface, "job-abandon"))?.status).toBe(
        EraseStatus.BlockedByUndo,
      );
      expect(store.calls).toBe(0);
      await backend.clock.advance(seconds(61));
      step(seconds(61));
      // erased at this look, and completed by one a minute later
      expect(await swept(surface)).toBe(0);
      expect(store.calls).toBe(1);
      step(minutes(1));
      expect(await swept(surface)).toBe(1);
      expect(store.calls).toBe(1);
      expect(sleeps).toStrictEqual([]);
      const report = await erasureStatusIn(backend.surface(), "job-abandon");
      expect(report?.status).toBe(EraseStatus.Completed);
      expect(report?.unfinishedUndo).toStrictEqual(["a"]);
    });

    it("a job whose undo still runs is taken, waits for nothing and stays blocked", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      const { clock, sleeps } = steppedClock();
      await backend.leases.openErasure({
        jobId: "job-wait",
        selector: { kind: ErasureKind.Tenant, tenantId: "default" },
        options: "{}",
      });
      const surface = backend.surface({ control, clock, stores: {} });
      const state = { failed: new Map(), onFailure: () => undefined };
      expect(await swept(surface, state)).toBe(1);
      expect(sleeps).toStrictEqual([]);
      expect((await erasureStatusIn(backend.surface(), "job-wait"))?.status).toBe(
        EraseStatus.BlockedByUndo,
      );
    });
  },
);

class Reading extends InMemoryExecutionLeaseRepository {
  reads = 0;
  override treesOfScope(
    ...args: Parameters<InMemoryExecutionLeaseRepository["treesOfScope"]>
  ): ReturnType<InMemoryExecutionLeaseRepository["treesOfScope"]> {
    this.reads += 1;
    return super.treesOfScope(...args);
  }
}

describe("#1471: what a request reads and does once it is taken over", () => {
  it("reads the trees for the manifest only when a sink is given", async () => {
    const database = new InMemoryDatabase();
    const clock = new VirtualClock();
    const leases = new Reading(
      storeClockOf(clock),
      applicationContextOf({
        name: "reading",
        version: "1.0.0",
        instanceId: "i-1",
        startedAt: new Date(0),
        profiles: ["test"],
      }),
      database,
    );
    const surface: EraseSurface = {
      leases,
      stores: {},
      control: undefined,
      clock,
      newJobId: () => `job-${String(leases.reads)}-${String(Math.random())}`,
    };
    await eraseDataIn(surface, { tenantId: "a" });
    const without = leases.reads;
    leases.reads = 0;
    await eraseDataIn(surface, { tenantId: "b" }, { provenanceManifest: () => undefined });
    expect(leases.reads).toBeGreaterThan(without);
  });
});

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the rest of the engine (%s)",
  (_name, make) => {
    it("a store with no data map and no eraseData is neither refused nor asked", async () => {
      const backend = make();
      const report = await eraseDataIn(backend.surface({ stores: { plain: {} } }), {
        tenantId: "acme",
      });
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.stores).toStrictEqual({});
    });

    it("stops at the store a request was taken over in, and tells the one that took it", async () => {
      const backend = make();
      const second = new Counting(1);
      const first = {
        eraseData: async (): Promise<StoreErasure> => {
          await backend.clock.advance(minutes(2));
          await backend.leases.claimErasure("job-stolen", seconds(60));
          return stored(1);
        },
      };
      await expect(
        eraseDataIn(
          backend.surface({ stores: { first, second }, newJobId: () => "job-stolen" }),
          {},
        ),
      ).rejects.toThrow("another instance took this erasure over: call it again for its report");
      expect(second.calls).toBe(0);
    });

    it("is taken over in the scrub, after every store ran, and says so instead of reporting", async () => {
      const backend = make();
      const store = new Counting(1);
      const scrub = {
        scrubStorage: async () => {
          await backend.clock.advance(minutes(2));
          await backend.leases.claimErasure("job-late", seconds(60));
          return { file: "/data/x.db", isClean: true };
        },
      };
      await expect(
        eraseDataIn(backend.surface({ stores: { store, scrub }, newJobId: () => "job-late" }), {}),
      ).rejects.toThrow(
        new ErasureError("another instance took this erasure over: call it again for its report"),
      );
      expect(store.calls).toBe(1);
    });

    it("asks the state of a tree with no thread as one, never under an empty thread id", async () => {
      const backend = make();
      await seedTrees(backend, { bare: undefined });
      const asked: (string | undefined)[] = [];
      const control = new Control();
      const read = control.executionStateOf.bind(control);
      control.executionStateOf = (tree) => {
        asked.push(tree.threadId);
        return read(tree);
      };
      await eraseDataIn(
        backend.surface({ control, stores: {} }),
        {},
        { undoDrainTimeout: 0 as Milliseconds },
      );
      expect(asked).toStrictEqual([undefined]);
    });

    it("takes every job of a long queue once even when none of them ends: a blocked job is not asked for again", async () => {
      const backend = make();
      const control = new Control();
      for (let i = 0; i < 25; i += 1) {
        const tenantId = `tenant-${String(i)}`;
        await backend.leases.claimExecutionId({
          executionId: `e-${String(i)}`,
          tenantId,
          ownerId: "u",
        });
        await backend.leases.openErasure({
          jobId: `job-${String(i).padStart(2, "0")}`,
          selector: { kind: ErasureKind.Tenant, tenantId },
          options: "{}",
        });
      }
      const taken = await swept(backend.surface({ control, stores: {} }), {
        failed: new Map(),
        onFailure: () => undefined,
      });
      expect(taken).toBe(25);
      expect(control.cancelled).toHaveLength(25);
    });

    it("keeps asking for jobs past the ones it is leaving, page after page of failures", async () => {
      const backend = make();
      const broken = new Counting(1, new Error("down"));
      for (let i = 0; i < 45; i += 1)
        await backend.leases.openErasure({
          jobId: `job-${String(i).padStart(2, "0")}`,
          selector: { kind: ErasureKind.Tenant, tenantId: `tenant-${String(i)}` },
          options: "{}",
        });
      const told: string[] = [];
      expect(
        await swept(backend.surface({ stores: { broken } }), {
          failed: new Map(),
          onFailure: (text) => told.push(text),
        }),
      ).toBe(0);
      expect(told).toHaveLength(45);
    });

    it("a resumed request is not drained again, and a knowledge base already erased is not asked again", async () => {
      const backend = make();
      await seedTrees(backend, { a: "u-1" });
      const control = new Control();
      control.overAfter.set("a", 0);
      const docs = new Recording();
      const rags = [{ name: "docs", scope: RagScope.Tenant, source: docs }];
      const surface = backend.surface({ control, stores: {}, rags });
      await eraseDataIn(surface, {});
      expect(control.cancelled).toHaveLength(1);
      expect(docs.deleted).toHaveLength(1);
      await seedTrees(backend, { b: "u-2" });
      const job = await backend.leases.openErasure({
        jobId: "job-resumed",
        selector: { kind: ErasureKind.Tenant, tenantId: "default" },
        options: "{}",
      });
      const claimed = await backend.leases.claimErasure(job.jobId, seconds(60));
      const done: Progress = {
        cancelled: 0,
        stores: { "rag:docs": reportOf(stored(1)) },
        unfinishedUndo: [],
      };
      await backend.leases.saveErasureState(
        claimed ?? failed(),
        { status: ErasureStatus.Erasing, state: JSON.stringify(done) },
        seconds(60),
      );
      await backend.clock.advance(minutes(2));
      const before = control.cancelled.length;
      // this look marks the new tree, and one a minute later completes
      expect(await swept(surface)).toBe(0);
      await backend.clock.advance(minutes(2));
      expect(await swept(surface)).toBe(1);
      expect(control.cancelled).toHaveLength(before);
      expect(docs.deleted).toHaveLength(1);
    });

    it("sweep forwards onLateFailure and notifies onLeft only for BlockedByUndo", async () => {
      const backend = make();
      await seedTrees(backend, { live: "u-1" });
      await backend.leases.openErasure({
        jobId: "job-late",
        selector: owner("u-1"),
        options: JSON.stringify({ undoDrainTimeout: 0 }),
      });
      const told: [string, readonly string[] | undefined][] = [];
      const left: [string, ErasureLeft][] = [];
      const control = new Control();
      control.overAfter.set("live", 99);
      const cancelExecution = vi.fn((request: ExecutionCancelRequest) => {
        request.onLateFailure?.(
          new ExecutionError.CompensationFailed({
            failures: [],
            cause: new Error("late boom"),
          }),
        );
        return Promise.resolve(ExecutionCancelOutcome.Requested);
      });
      const surface = backend.surface({
        control: {
          cancelExecution,
          executionStateOf: (tree) => control.executionStateOf(tree),
          claimExecutionId: () => Promise.resolve(true),
        },
        stores: {},
      });
      await swept(surface, {
        onFailure: (text, about) => told.push([text, about]),
        onLeft: (job, why) => {
          left.push([job.jobId, why]);
          return Promise.resolve();
        },
      });
      expect(told.length).toBeGreaterThanOrEqual(1);
      expect(told[0]?.[1]).toStrictEqual([told[0]?.[0]]);
      expect(left).toStrictEqual([["job-late", { reason: "blocked" }]]);

      // also works when onLeft is absent
      await backend.clock.advance(minutes(2));
      await expect(swept(surface, {})).resolves.toBe(1);

      // Completed and Running do not call onLeft
      const leftAfterDone: string[] = [];
      const doneControl = new Control();
      doneControl.overAfter.set("live", 0);
      await backend.clock.advance(minutes(2));
      await swept(backend.surface({ control: doneControl, stores: {} }), {
        onLeft: (job) => {
          leftAfterDone.push(job.jobId);
          return Promise.resolve();
        },
      });
      expect(leftAfterDone).toStrictEqual([]);
    });

    it("drain treats CompensationFailed as finished and counts late failures without double-counting cancellations", async () => {
      const backend = make();
      await seedTrees(backend, { comp: "u-1" });
      const sleeps: number[] = [];
      const compControl: ExecutionControl = {
        cancelExecution: () =>
          Promise.reject(
            new ExecutionError.CompensationFailed({
              failures: [],
              cause: new Error("refund failed"),
            }),
          ),
        executionStateOf: () =>
          Promise.resolve({ status: DurableExecutionStatus.Failed, reason: "refund failed" }),
        claimExecutionId: () => Promise.resolve(true),
      };
      const report = await eraseDataIn(
        backend.surface({
          control: compControl,
          stores: {},
          clock: {
            now: () => backend.clock.now(),
            monotonicNow: () => backend.clock.monotonicNow(),
            sleep: (delay) => {
              sleeps.push(delay);
              return backend.clock.advance(delay);
            },
          },
        }),
        owner("u-1"),
      );
      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.trees.cancelled).toBe(1);
      expect(sleeps).toHaveLength(30);

      // Late failure on round 1 while still running once, then cancelled
      const lateBackend = make();
      await seedTrees(lateBackend, { r1: "u-2" });
      let looks = 0;
      const lateControl: ExecutionControl = {
        cancelExecution: (request) => {
          request.onLateFailure?.(new Error("late boom"));
          return Promise.resolve(ExecutionCancelOutcome.Requested);
        },
        executionStateOf: () => {
          looks += 1;
          return Promise.resolve({
            status: looks === 1 ? DurableExecutionStatus.Running : DurableExecutionStatus.Cancelled,
          });
        },
        claimExecutionId: () => Promise.resolve(true),
      };
      const lateReport = await eraseDataIn(
        lateBackend.surface({ control: lateControl, stores: {} }),
        owner("u-2"),
        { abandonUndo: true },
      );
      expect(lateReport.trees.cancelled).toBe(1);

      // Late failure that never stops fails with ErasureTreesFailedError
      const stuckBackend = make();
      await seedTrees(stuckBackend, { r2: "u-3" });
      const stuckControl: ExecutionControl = {
        cancelExecution: (request) => {
          request.onLateFailure?.(new Error("late stuck"));
          return Promise.resolve(ExecutionCancelOutcome.Requested);
        },
        executionStateOf: () => Promise.resolve({ status: DurableExecutionStatus.Running }),
        claimExecutionId: () => Promise.resolve(true),
      };
      await expect(
        eraseDataIn(stuckBackend.surface({ control: stuckControl, stores: {} }), owner("u-3"), {
          undoDrainTimeout: 0 as Milliseconds,
        }),
      ).rejects.toMatchObject({ executionIds: ["r2"] });

      // Late CompensationFailed is reported via onLateFailure and still completes
      const lateCompBackend = make();
      await seedTrees(lateCompBackend, { r3: "u-4" });
      const lateCompErrors: string[] = [];
      const lateCompControl: ExecutionControl = {
        cancelExecution: (request) => {
          request.onLateFailure?.(
            new ExecutionError.CompensationFailed({
              failures: [],
              cause: new Error("refund failed"),
            }),
          );
          return Promise.resolve(ExecutionCancelOutcome.Requested);
        },
        executionStateOf: () => Promise.resolve({ status: DurableExecutionStatus.Cancelled }),
        claimExecutionId: () => Promise.resolve(true),
      };
      await lateCompBackend.leases.openErasure({
        jobId: "job-late-comp",
        selector: owner("u-4"),
        options: "{}",
      });
      await swept(lateCompBackend.surface({ control: lateCompControl, stores: {} }), {
        onFailure: (text) => lateCompErrors.push(text),
      });
      expect(lateCompErrors.length).toBeGreaterThanOrEqual(1);
    });

    it("swept skips missing onLeft for BlockedByUndo and keeps failed backoff while more pages exist", async () => {
      const blockedBackend = make();
      await seedTrees(blockedBackend, { stuck: "u-blocked" });
      await blockedBackend.leases.openErasure({
        jobId: "job-blocked",
        selector: owner("u-blocked"),
        options: JSON.stringify({ undoDrainTimeout: 0 }),
      });
      const runningControl: ExecutionControl = {
        cancelExecution: () => Promise.resolve(ExecutionCancelOutcome.Requested),
        executionStateOf: () => Promise.resolve({ status: DurableExecutionStatus.Running }),
        claimExecutionId: () => Promise.resolve(true),
      };
      const onFailure = vi.fn();
      expect(
        await swept(blockedBackend.surface({ control: runningControl, stores: {} }), {
          onLeft: undefined,
          onFailure,
        }),
      ).toBe(1);
      expect(onFailure).not.toHaveBeenCalled();
      expect(
        (await erasureStatusIn(blockedBackend.surface({ control: runningControl }), "job-blocked"))
          ?.status,
      ).toBe(EraseStatus.BlockedByUndo);

      const pageBackend = make();
      const now = pageBackend.clock.now().getTime();
      const failed = new Map([["job-later", { until: now + 60_000, pause: seconds(60) }]]);
      for (let i = 0; i < 21; i += 1)
        await pageBackend.leases.openErasure({
          jobId: `job-page-${String(i)}`,
          selector: owner(`u-page-${String(i)}`),
          options: "{}",
        });
      let looks = 0;
      await swept(pageBackend.surface({ stores: {} }), {
        failed,
        isStopped: () => {
          looks += 1;
          return looks > 1;
        },
      });
      expect(failed.has("job-later")).toBe(true);
    });

    it("erasureStatusIn handles fork-less erasing jobs, fork state, and legacy final reports without forks", async () => {
      const backend = make();
      const surface = backend.surface();
      const openAndSave = async (jobId: string, status: ErasureStatus, state: string) => {
        await backend.leases.openErasure({ jobId, selector: owner(jobId), options: "{}" });
        const claimed = await backend.leases.claimErasure(jobId, seconds(60));
        if (claimed === undefined) throw new Error("expected claim");
        if (status === ErasureStatus.Completed) await backend.leases.finishErasure(claimed, state);
        else await backend.leases.saveErasureState(claimed, { status, state }, seconds(60));
      };
      await openAndSave(
        "no-forks",
        ErasureStatus.Erasing,
        JSON.stringify({ cancelled: 0, stores: {}, unfinishedUndo: [], isOwnErased: true }),
      );
      expect((await erasureStatusIn(surface, "no-forks"))?.status).toBe(EraseStatus.Running);

      await openAndSave(
        "wait-fork",
        ErasureStatus.Erasing,
        JSON.stringify({
          cancelled: 0,
          stores: {},
          unfinishedUndo: [],
          isOwnErased: true,
          forks: [{ threadId: "t-b", jobId: "j-b", isErased: false }],
        }),
      );
      expect((await erasureStatusIn(surface, "wait-fork"))?.status).toBe(
        EraseStatus.WaitingForForks,
      );

      await openAndSave(
        "done-fork",
        ErasureStatus.Erasing,
        JSON.stringify({
          cancelled: 0,
          stores: {},
          unfinishedUndo: [],
          isOwnErased: true,
          forks: [{ threadId: "t-b", jobId: "j-b", isErased: true }],
        }),
      );
      expect((await erasureStatusIn(surface, "done-fork"))?.status).toBe(EraseStatus.Running);

      await openAndSave(
        "not-own",
        ErasureStatus.Erasing,
        JSON.stringify({
          cancelled: 0,
          stores: {},
          unfinishedUndo: [],
          forks: [{ threadId: "t-b", jobId: "j-b", isErased: false }],
        }),
      );
      expect((await erasureStatusIn(surface, "not-own"))?.status).toBe(EraseStatus.Running);

      const legacyReport: Record<string, unknown> = {
        jobId: "legacy",
        status: EraseStatus.Completed,
        selector: { tenantId: "default", ownerId: "legacy" },
        trees: { total: 0, cancelled: 0, notSelected: 0 },
        stores: {},
        kept: [],
        unfinishedUndo: [],
        notices: [],
        outOfReach: {
          tracingBackend: true,
          logs: true,
          backups: true,
          inFlightObjectStoragePuts: true,
          gitEvalCases: {
            selector: "--owner legacy",
            erasedExecutionCount: 0,
            erasedThreadCount: 0,
            sampleExecutionIds: [],
            sampleThreadIds: [],
            truncated: false,
          },
        },
      };
      await openAndSave("legacy", ErasureStatus.Completed, JSON.stringify(legacyReport));
      expect((await erasureStatusIn(surface, "legacy"))?.forks).toStrictEqual([]);
    });
  },
);

class Recording extends RagSource {
  readonly deleted: RagDeleteOptions[] = [];
  protected override retrieve() {
    return { results: [] };
  }
  protected override deleteScope(options: RagDeleteOptions): number {
    this.deleted.push(options);
    return 2;
  }
}
