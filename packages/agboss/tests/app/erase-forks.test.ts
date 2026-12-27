/**
 * #1621 — an erasure follows the live forks of what it erases (a fork holds a copy of its source's data): the fork's whole
 * thread, over forks of forks, whoever owns it. Each thread is a request of its own, and the first one is complete only after all
 * of them erased their data: a fork that still runs, or whose store cannot be read, leaves it visibly unfinished and keeps no
 * other fork from its turn; the recovery sweep ends it. On the in-memory and the SQLite lease stores.
 */
import { describe, expect, it, vi } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { forksReached, latestForkMarkedAt, lookedForks } from "../../src/app/erase-forks.js";
import { cancelErasureIn, erasureStatusIn } from "../../src/app/erase-jobs.js";
import { progressOf, type Progress } from "../../src/app/erase-report.js";
import { settled, type HeldJob } from "../../src/app/erase-run-settle.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { TREE_CLOCK_SKEW_MARGIN } from "../../src/infrastructure/ended-tree-gc.js";
import { ForkSourceGoneError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import { EraseStatus, type EraseSelection } from "../../src/app/erase-types.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type DurableExecutionState,
  type ExecutionCancelRequest,
  type ExecutionControl,
  type ExecutionTreeOfThread,
} from "../../src/app/execution-control.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureTarget,
  type StoreErasure,
} from "../../src/infrastructure/execution-erasure.js";
import { days, minutes, type Milliseconds } from "../../src/units/index.js";
import { BACKENDS, swept, type ActorBackend } from "./erase-actor.fixture.js";

const TENANT = "default";
const NO_WAIT = { undoDrainTimeout: 0 as Milliseconds };
const nothing: StoreErasure = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };

/** A store that says which selectors it erased, and fails at the threads of `down`. */
class Store {
  readonly asked: string[] = [];
  readonly down = new Set<string>();
  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    const key =
      scope.kind === ErasureKind.Thread
        ? scope.threadId
        : scope.kind === ErasureKind.Owner
          ? scope.ownerId
          : scope.tenantId;
    this.asked.push(key);
    if (this.down.has(key)) return Promise.reject(new Error("the row cannot be read"));
    return Promise.resolve(nothing);
  }
}

/** The runs: over, but for the ones of `running`. */
class Control implements ExecutionControl {
  readonly running = new Set<string>();
  readonly cancelled: string[] = [];
  cancelExecution({ rootExecutionId }: ExecutionCancelRequest) {
    this.cancelled.push(rootExecutionId);
    return Promise.resolve(ExecutionCancelOutcome.Requested);
  }
  executionStateOf({ rootExecutionId }: ExecutionTreeOfThread): Promise<DurableExecutionState> {
    return Promise.resolve(
      this.running.has(rootExecutionId)
        ? { status: DurableExecutionStatus.Running }
        : { status: DurableExecutionStatus.Cancelled },
    );
  }
  claimExecutionId() {
    return Promise.resolve(true);
  }
}

interface World {
  readonly backend: ActorBackend;
  readonly store: Store;
  readonly control: Control;
  readonly surface: EraseSurface;
}

function worldOf(make: () => ActorBackend): World {
  const backend = make();
  const store = new Store();
  const control = new Control();
  return { backend, store, control, surface: backend.surface({ control, stores: { store } }) };
}

/** An execution in a thread of its own (`t-<id>`) with an owner of its own (`o-<id>`), a fork when it names a source. */
const claimed = (
  { backend }: World,
  id: string,
  source?: string,
  keys: { readonly ownerId?: string; readonly threadId?: string } = {
    ownerId: `o-${id}`,
    threadId: `t-${id}`,
  },
): Promise<boolean> =>
  backend.leases.claimExecutionId({
    executionId: id,
    tenantId: TENANT,
    ...keys,
    ...(source === undefined ? {} : { forkedFrom: { rootExecutionId: source } }),
  });

/** a <- b <- c, and one that has nothing to do with them. */
async function chain(world: World): Promise<void> {
  await claimed(world, "a");
  await claimed(world, "b", "a");
  await claimed(world, "c", "b");
  await claimed(world, "other");
}

const erasedRoots = async ({ backend }: World): Promise<string[]> =>
  (
    await backend.leases.treesOfScope({ kind: ErasureKind.Tenant, tenantId: TENANT }, { limit: 50 })
  ).items
    .filter((tree) => tree.isErased)
    .map((tree) => tree.rootExecutionId);

/** A look of the recovery sweep, once the runners' leases of the first call are over. */
async function sweptLater(world: World, told: string[] = []): Promise<void> {
  await world.backend.clock.advance(minutes(10));
  await swept(world.surface, { onFailure: (text) => told.push(text) });
}

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1621: an erasure follows the forks of its trees (%s)",
  (_name, make) => {
    it.each([
      ["thread", { threadId: "t-a" }, "t-a"],
      ["owner", { ownerId: "o-a" }, "o-a"],
    ] as const)(
      "by %s: the threads of a fork and of a fork's fork are erased with it, and the report names them",
      async (_what, selection: EraseSelection, own) => {
        const world = worldOf(make);
        await chain(world);

        const report = await eraseDataIn(world.surface, selection);

        expect(report.status).toBe(EraseStatus.Completed);
        expect(report.trees.total).toBe(1);
        expect(report.forks).toMatchObject([
          { threadId: "t-b", isErased: true },
          { threadId: "t-c", isErased: true },
        ]);
        expect(world.store.asked).toEqual([own, "t-b", "t-c"]);
        expect(await erasedRoots(world)).toEqual(["a", "b", "c"]);
        expect(await world.backend.leases.unfinishedErasures(10)).toEqual([]);
        // the report reads the same later, and each fork's thread has a report of its own
        expect(await erasureStatusIn(world.surface, report.jobId)).toEqual(report);
        for (const { jobId, threadId } of report.forks)
          expect(await erasureStatusIn(world.surface, jobId ?? "")).toMatchObject({
            status: EraseStatus.Completed,
            selector: { threadId },
          });
      },
    );

    it("a fork whose claim another connection commits only as its source is marked is found after the mark", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      const { leases } = world.backend;
      const markErased = leases.markErased.bind(leases);
      const forksOf = leases.forksOf.bind(leases);
      let isMarked = false;
      await claimed(world, "b", "a");
      // a networked store: the mark waits for the claim, no read before it sees the fork
      world.surface.leases.markErased = async (tree) => {
        const marked = await markErased(tree);
        isMarked ||= tree.rootExecutionId === "a";
        return marked;
      };
      world.surface.leases.forksOf = (source, page) =>
        isMarked ? forksOf(source, page) : Promise.resolve({ items: [] });

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report).toMatchObject({
        status: EraseStatus.Completed,
        forks: [{ threadId: "t-b", isErased: true }],
      });
      expect(await erasedRoots(world)).toEqual(["a", "b"]);
    });

    it.each([
      ["this instance", undefined],
      ["another instance, just before it says so", "t-b"],
    ])(
      "a fork of a fork whose claim shows only once the fork is marked, by %s, is waited for and erased",
      async (_by, elsewhere) => {
        const world = worldOf(make);
        await claimed(world, "a");
        await claimed(world, "b", "a");
        await claimed(world, "c", "b");
        const { leases } = world.backend;
        const markErased = leases.markErased.bind(leases);
        const forksOf = leases.forksOf.bind(leases);
        let isMarked = false;
        world.surface.leases.markErased = async (tree) => {
          const marked = await markErased(tree);
          isMarked ||= tree.rootExecutionId === "b";
          return marked;
        };
        // the claim of c commits only as b is marked: no read of b's forks before that has it
        world.surface.leases.forksOf = (source, page) =>
          source.rootExecutionId === "b" && !isMarked
            ? Promise.resolve({ items: [] })
            : forksOf(source, page);
        if (elsewhere !== undefined) {
          // the fork's request runs elsewhere, to its end, while this one looks at it
          const claimErasure = leases.claimErasure.bind(leases);
          let isTaken = false;
          world.surface.leases.claimErasure = async (jobId, ...rest) => {
            const job = await leases.erasureJobOf(jobId);
            const isTheirs =
              job?.selector.kind === ErasureKind.Thread && job.selector.threadId === elsewhere;
            if (!isTheirs || isTaken) return claimErasure(jobId, ...rest);
            isTaken = true;
            await eraseDataIn(world.surface, { threadId: elsewhere });
            return undefined;
          };
        }

        const report = await eraseDataIn(world.surface, { threadId: "t-a" });

        expect(report).toMatchObject({
          status: EraseStatus.Completed,
          forks: [
            { threadId: "t-b", isErased: true },
            { threadId: "t-c", isErased: true },
          ],
        });
        expect(await erasedRoots(world)).toEqual(["a", "b", "c"]);
      },
    );

    it("never says completed while a late fork of a fork cannot be erased", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "c", "b");
      const { leases } = world.backend;
      const markErased = leases.markErased.bind(leases);
      const forksOf = leases.forksOf.bind(leases);
      let isMarked = false;
      world.surface.leases.markErased = async (tree) => {
        const marked = await markErased(tree);
        isMarked ||= tree.rootExecutionId === "b";
        return marked;
      };
      world.surface.leases.forksOf = (source, page) =>
        source.rootExecutionId === "b" && !isMarked
          ? Promise.resolve({ items: [] })
          : forksOf(source, page);
      world.store.down.add("t-c");

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report).toMatchObject({
        status: EraseStatus.WaitingForForks,
        forks: [
          { threadId: "t-b", isErased: true },
          { threadId: "t-c", isErased: false },
        ],
      });
      const forkB = report.forks.find((f) => f.threadId === "t-b");
      expect(await world.backend.leases.claimErasure(forkB?.jobId ?? "", minutes(1))).toBeDefined();
      // the fork's own request has not ended either: it waits for the same one
      const [fork] = report.forks;
      const theirs = await erasureStatusIn(world.surface, fork?.jobId ?? "");
      expect(theirs?.status).not.toBe(EraseStatus.Completed);
      world.store.down.clear();
      await sweptLater(world);
      await sweptLater(world);
      for (const jobId of [report.jobId, fork?.jobId ?? ""])
        expect((await erasureStatusIn(world.surface, jobId))?.status).toBe(EraseStatus.Completed);
      expect(await erasedRoots(world)).toEqual(["a", "b", "c"]);
    });

    it("a fork's own later turns go with its thread; the source of what is erased stays", async () => {
      const world = worldOf(make);
      await chain(world);
      await claimed(world, "b-2", undefined, { ownerId: "o-b", threadId: "t-b" });

      const report = await eraseDataIn(world.surface, { threadId: "t-b" });

      expect(report.forks).toMatchObject([{ threadId: "t-c" }]);
      expect(await erasedRoots(world)).toEqual(["b", "b-2", "c"]);
    });

    it("a fork of a fork's later turn is found too", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "b-2", undefined, { ownerId: "o-b", threadId: "t-b" });
      await claimed(world, "c", "b-2");

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report.status).toBe(EraseStatus.Completed);
      expect(await erasedRoots(world)).toEqual(["a", "b", "b-2", "c"]);
    });

    it("a fork the selector reaches itself is no second request: the owner's own fork, and every fork of a tenant", async () => {
      for (const selection of [{ ownerId: "ann" }, {}]) {
        const world = worldOf(make);
        await claimed(world, "a", undefined, { ownerId: "ann", threadId: "t-a" });
        await claimed(world, "b", "a", { ownerId: "ann", threadId: "t-b" });

        const report = await eraseDataIn(world.surface, selection);

        expect(report).toMatchObject({ status: EraseStatus.Completed, forks: [] });
        expect(world.store.asked).toHaveLength(1);
        expect(await erasedRoots(world)).toEqual(["a", "b"]);
      }
    });

    it("but a fork of the owner's own fork that somebody else has is followed", async () => {
      const world = worldOf(make);
      await claimed(world, "a", undefined, { ownerId: "ann", threadId: "t-a" });
      await claimed(world, "b", "a", { ownerId: "ann", threadId: "t-b" });
      await claimed(world, "c", "b");

      const report = await eraseDataIn(world.surface, { ownerId: "ann" });

      expect(report.forks).toMatchObject([{ threadId: "t-c", isErased: true }]);
      expect(await erasedRoots(world)).toEqual(["a", "b", "c"]);
    });

    it("a fork that died before its thread is marked erased all the same, so a slow start of it is refused", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a", {});

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report).toMatchObject({ status: EraseStatus.Completed, forks: [] });
      expect(await erasedRoots(world)).toEqual(["a", "b"]);
    });

    it("a cycle of forks ends: every thread of it is erased once", async () => {
      const world = worldOf(make);
      // t-a holds a and a-2; b is a fork of a, and a-2 one of b
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "a-2", "b", { ownerId: "o-a", threadId: "t-a" });

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.forks).toMatchObject([{ threadId: "t-b", isErased: true }]);
      expect(world.store.asked).toEqual(["t-a", "t-b"]);
      expect(await world.backend.leases.unfinishedErasures(10)).toEqual([]);
    });

    it("two requests for two threads that are forks of each other do not wait for each other for ever", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "a-2", "b", { ownerId: "o-a", threadId: "t-a" });
      world.control.running.add("b");
      world.control.running.add("a");
      const first = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);
      const second = await eraseDataIn(world.surface, { threadId: "t-b" }, NO_WAIT);
      expect([first.status, second.status]).toEqual([
        EraseStatus.BlockedByUndo,
        EraseStatus.BlockedByUndo,
      ]);

      world.control.running.clear();
      await sweptLater(world);
      await sweptLater(world);

      for (const { jobId } of [first, second])
        expect((await erasureStatusIn(world.surface, jobId))?.status).toBe(EraseStatus.Completed);
    });

    it("a fork that still runs leaves the request unfinished and named, the other forks erased; the sweep ends it once the fork is over", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      for (const id of ["b", "c", "d"]) await claimed(world, id, "a");
      world.control.running.add("c");

      const beforeWait = world.backend.clock.now().getTime();
      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(world.backend.clock.now().getTime()).toBe(beforeWait);
      expect(report.status).toBe(EraseStatus.WaitingForForks);
      expect(report.forks).toMatchObject([
        { threadId: "t-b", isErased: true },
        { threadId: "t-c", isErased: false },
        { threadId: "t-d", isErased: true },
      ]);
      expect(world.control.cancelled).toContain("c");
      expect(await erasedRoots(world)).toEqual(["a", "b", "d"]);
      expect(await erasureStatusIn(world.surface, report.jobId)).toMatchObject({
        status: EraseStatus.WaitingForForks,
        forks: report.forks,
      });
      // still blocked: neither the source nor the fork takes a new start
      for (const threadId of ["t-a", "t-c"])
        await expect(claimed(world, "late", undefined, { threadId })).rejects.toBeInstanceOf(
          ErasureInProgressError,
        );
      await sweptLater(world);
      expect((await erasureStatusIn(world.surface, report.jobId))?.status).toBe(
        EraseStatus.WaitingForForks,
      );

      world.control.running.clear();
      await sweptLater(world);
      await sweptLater(world);

      expect(await erasureStatusIn(world.surface, report.jobId)).toMatchObject({
        status: EraseStatus.Completed,
        forks: [{ isErased: true }, { isErased: true }, { isErased: true }],
      });
      expect(await erasedRoots(world)).toEqual(["a", "b", "c", "d"]);
      // nothing was erased twice
      expect(world.store.asked.toSorted()).toEqual(["t-a", "t-b", "t-c", "t-d"]);
    });

    it("a request that only waits for its forks is given back: asked again at once, it goes on and ends", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      world.control.running.add("b");
      const first = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);
      expect(first.status).toBe(EraseStatus.WaitingForForks);

      world.control.running.clear();
      // the clock did not move, so a runner's lease that was kept would still be held
      const again = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);

      expect(again).toMatchObject({
        jobId: first.jobId,
        status: EraseStatus.Completed,
        forks: [{ threadId: "t-b", isErased: true }],
      });
    });

    it("abandonUndo asked for the source holds for a fork whose own request was open without it", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      world.control.running.add("b");
      const own = await eraseDataIn(world.surface, { threadId: "t-b" }, NO_WAIT);
      expect(own.status).toBe(EraseStatus.BlockedByUndo);

      const report = await eraseDataIn(
        world.surface,
        { threadId: "t-a" },
        { ...NO_WAIT, abandonUndo: true },
      );
      await sweptLater(world);
      await sweptLater(world);

      // b never drained: only the option ends its request
      expect(world.control.running.has("b")).toBe(true);
      for (const { jobId } of [own, report])
        expect((await erasureStatusIn(world.surface, jobId))?.status).toBe(EraseStatus.Completed);
      expect(await erasedRoots(world)).toEqual(["a", "b"]);
    });

    it("a store that cannot be read for one fork leaves the request unfinished and stops no other; it ends once the store is back", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      for (const id of ["b", "c"]) await claimed(world, id, "a");
      await claimed(world, "of-b", "b");
      world.store.down.add("t-b");

      const beforeWait = world.backend.clock.now().getTime();
      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(world.backend.clock.now().getTime()).toBe(beforeWait);
      expect(report.status).toBe(EraseStatus.WaitingForForks);
      expect(report.forks).toMatchObject([
        { threadId: "t-b", isErased: false },
        { threadId: "t-c", isErased: true },
        { threadId: "t-of-b", isErased: true },
      ]);
      const told: string[] = [];
      await sweptLater(world, told);
      // the fork's own request says what is wrong with it
      expect(told).toEqual([expect.stringContaining("the row cannot be read")]);
      expect((await erasureStatusIn(world.surface, report.jobId))?.status).toBe(
        EraseStatus.WaitingForForks,
      );

      world.store.down.clear();
      await sweptLater(world);
      await sweptLater(world);
      expect((await erasureStatusIn(world.surface, report.jobId))?.status).toBe(
        EraseStatus.Completed,
      );
    });

    it("a fork whose erasure another instance runs is waited for, not run twice", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      const theirs = await world.backend.leases.openErasure({
        jobId: "theirs",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-b" },
        options: "{}",
      });
      await world.backend.leases.claimErasure(theirs.jobId, minutes(1));

      const report = await eraseDataIn(world.surface, { threadId: "t-a" });

      expect(report).toMatchObject({
        status: EraseStatus.WaitingForForks,
        forks: [{ threadId: "t-b", jobId: "theirs", isErased: false }],
      });
      expect(world.store.asked).toEqual(["t-a"]);
    });

    it("a fork's erasure that is called off is asked for again: the source's is irreversible by then", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      world.control.running.add("b");
      const report = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);
      const [fork] = report.forks;
      expect((await cancelErasureIn(world.surface, fork?.jobId ?? "")).status).toBe(
        EraseStatus.Cancelled,
      );
      world.control.running.clear();

      // a new request, its run, and the source's end
      for (let look = 1; look <= 3; look += 1) await sweptLater(world);

      expect((await erasureStatusIn(world.surface, report.jobId))?.status).toBe(
        EraseStatus.Completed,
      );
      expect(await erasedRoots(world)).toEqual(["a", "b"]);
    });

    it("a request whose own undo does not drain touches no fork: called off, nothing of them changed", async () => {
      const world = worldOf(make);
      await chain(world);
      world.control.running.add("a");

      const report = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);

      expect(report.status).toBe(EraseStatus.BlockedByUndo);
      // the forks it is going to take are named before it takes them
      expect(report.forks).toEqual([
        { threadId: "t-b", isErased: false },
        { threadId: "t-c", isErased: false },
      ]);
      await cancelErasureIn(world.surface, report.jobId);
      expect(world.control.cancelled).toEqual(["a"]);
      expect(await claimed(world, "b-2", undefined, { threadId: "t-b" })).toBe(true);
    });

    it("a dry run names the forks and opens nothing", async () => {
      const world = worldOf(make);
      await chain(world);

      const report = await eraseDataIn(world.surface, { threadId: "t-a" }, { dryRun: true });

      expect(report).toMatchObject({
        status: EraseStatus.DryRun,
        forks: [{ threadId: "t-b" }, { threadId: "t-c" }],
      });
      expect(await world.backend.leases.unfinishedErasures(10)).toEqual([]);
      expect(await erasedRoots(world)).toEqual([]);
    });

    it("abandonUndo holds for the forks too", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      world.control.running.add("b");

      const report = await eraseDataIn(
        world.surface,
        { threadId: "t-a" },
        { ...NO_WAIT, abandonUndo: true },
      );

      expect(report.status).toBe(EraseStatus.Completed);
      const [fork] = report.forks;
      expect(await erasureStatusIn(world.surface, fork?.jobId ?? "")).toMatchObject({
        status: EraseStatus.Completed,
        unfinishedUndo: ["b"],
      });
    });

    it("of a <- b <- c with b long over and swept, an erasure of a still reaches c", async () => {
      const world = worldOf(make);
      const { leases, clock } = world.backend;
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "c", "b");
      for (const root of ["a", "b"]) {
        const lease = await leases.acquire(TENANT, root, minutes(1));
        if (lease === undefined) throw new Error("a free tree's first acquire must take it");
        await leases.release(lease);
      }
      await clock.advance(days(400));
      await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
      const gone = await leases.deleteCollectableFencesBefore?.(clock.now(), 10, (trees) =>
        Promise.resolve(trees.map(() => false)),
      );
      expect(gone).toEqual([]);

      const report = await eraseDataIn(world.surface, { ownerId: "o-a" });

      expect(report.status).toBe(EraseStatus.Completed);
      expect(await erasedRoots(world)).toEqual(["a", "b", "c"]);
    });

    it("a chain and a fan-out longer than a page are followed whole", async () => {
      const world = worldOf(make);
      await claimed(world, "f0");
      for (let i = 1; i <= 12; i += 1) await claimed(world, `f${String(i)}`, `f${String(i - 1)}`);
      const wide = Array.from({ length: 510 }, (_, i) => `w${String(i).padStart(3, "0")}`);
      for (const id of wide) await claimed(world, id, "f12", { threadId: "t-wide" });
      await claimed(world, "last", wide.at(-1));

      const report = await eraseDataIn(world.surface, { threadId: "t-f0" });

      expect(report.status).toBe(EraseStatus.Completed);
      expect(report.forks).toHaveLength(14);
      expect(await world.backend.leases.unfinishedErasures(50)).toEqual([]);
    });

    it("abandonUndo asked on an Ingress for a request that only waits for its fork is kept, and the fork's undo abandoned", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await claimed(world, "b", "a");
      world.control.running.add("b");
      const first = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);
      expect(first.status).toBe(EraseStatus.WaitingForForks);

      const asked = await eraseDataIn(
        { ...world.surface, runsJobs: false },
        { threadId: "t-a" },
        { ...NO_WAIT, abandonUndo: true },
      );

      expect(asked.status).toBe(EraseStatus.Running);
      for (let look = 0; look < 4; look += 1) await sweptLater(world);
      const ended = await erasureStatusIn(world.surface, first.jobId);
      expect(ended?.status).toBe(EraseStatus.Completed);
      expect(await erasedRoots(world)).toEqual(["a", "b"]);
    });

    it("a fork's lease that ran out while the other forks were looked at does not fail the source's call", async () => {
      const world = worldOf(make);
      const { clock } = world.backend;
      const slow = 45_000 as Milliseconds;
      await claimed(world, "a");
      await claimed(world, "b", "a");
      await claimed(world, "c", "b");
      await claimed(world, "d", "a");
      world.control.running.add("c");
      // two looks after b's are together longer than a runner's lease
      const erase = world.store.eraseData.bind(world.store);
      world.store.eraseData = async (target) => {
        const { scope } = target;
        if (scope.kind === ErasureKind.Thread && scope.threadId === "t-d")
          await clock.advance(slow);
        return erase(target);
      };
      const stateOf = world.control.executionStateOf.bind(world.control);
      world.control.executionStateOf = async (tree) => {
        if (tree.rootExecutionId === "c") await clock.advance(slow);
        return stateOf(tree);
      };

      const report = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);

      expect(report.status).toBe(EraseStatus.WaitingForForks);
      expect(await erasedRoots(world)).toEqual(["a", "b", "d"]);
    });

    it("fork claim rules: rejects unclaimed root, enforces origin/source blocks, keeps origin keys, and preserves existing fork link", async () => {
      const world = worldOf(make);
      const { leases } = world.backend;

      // unclaimed root whose id only appears as a child's rootExecutionId
      await leases.claimExecutionId({
        tenantId: TENANT,
        executionId: "child-only",
        rootExecutionId: "unclaimed-root",
      });
      await expect(
        leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-unclaimed",
          forkedFrom: { rootExecutionId: "unclaimed-root" },
        }),
      ).rejects.toBeInstanceOf(ForkSourceGoneError);

      // keyless source + blocked owner on fork origin
      await leases.claimExecutionId({ tenantId: TENANT, executionId: "src-k" });
      await leases.openErasure({
        jobId: "blk-o-x",
        selector: { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "o-x" },
        options: "{}",
      });
      await expect(
        leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-blk-origin",
          forkedFrom: { rootExecutionId: "src-k", ownerId: "o-x" },
        }),
      ).rejects.toBeInstanceOf(ErasureInProgressError);

      // keyless source inherits origin keys when not blocked
      await leases.claimExecutionId({
        tenantId: TENANT,
        executionId: "f-inherit",
        forkedFrom: { rootExecutionId: "src-k", ownerId: "o-a", threadId: "t-a" },
      });
      const owned = await leases.treesOfScope(
        { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "o-a" },
        { limit: 10 },
      );
      expect(owned.items.map((t) => t.rootExecutionId)).toContain("src-k");

      // source with owner/thread blocked on owner or thread refuses keyless fork
      await leases.claimExecutionId({
        tenantId: TENANT,
        executionId: "src-o",
        ownerId: "o-blk",
        threadId: "t-blk",
      });
      await leases.openErasure({
        jobId: "blk-o",
        selector: { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "o-blk" },
        options: "{}",
      });
      await expect(
        leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-blk-o",
          forkedFrom: { rootExecutionId: "src-o" },
        }),
      ).rejects.toBeInstanceOf(ErasureInProgressError);

      await leases.claimExecutionId({
        tenantId: TENANT,
        executionId: "src-t",
        ownerId: "o-ok",
        threadId: "t-blk2",
      });
      await leases.openErasure({
        jobId: "blk-t",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-blk2" },
        options: "{}",
      });
      await expect(
        leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-blk-t",
          forkedFrom: { rootExecutionId: "src-t" },
        }),
      ).rejects.toBeInstanceOf(ErasureInProgressError);

      // erased source refuses fork with exact claim details
      await leases.claimExecutionId({ tenantId: TENANT, executionId: "src-erased" });
      await leases.markErased({ tenantId: TENANT, rootExecutionId: "src-erased" });
      await expect(
        leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-erased",
          forkedFrom: { rootExecutionId: "src-erased" },
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ExecutionError.Erased &&
          error.details?.scopeKey === "claim" &&
          error.details.leaseExecutionId === "f-erased" &&
          error.details.rootExecutionId === "src-erased" &&
          error.details.effect === "claimExecutionId",
      );

      // re-claiming an existing id with a different forkedFrom returns false without touching forksOf
      expect(
        await leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-inherit",
          forkedFrom: { rootExecutionId: "src-erased" },
        }),
      ).toBe(false);
      expect(
        (await leases.forksOf({ tenantId: TENANT, rootExecutionId: "src-erased" }, { limit: 10 }))
          .items,
      ).toStrictEqual([]);

      // keyless source + keyless fork succeeds without throwing
      await leases.claimExecutionId({ tenantId: TENANT, executionId: "src-bare" });
      expect(
        await leases.claimExecutionId({
          tenantId: TENANT,
          executionId: "f-bare",
          forkedFrom: { rootExecutionId: "src-bare" },
        }),
      ).toBe(true);
    });

    it("walk handles 501 forks, bare chains, deduplication, tenant skip, lookedForks, and latestForkMarkedAt", async () => {
      const world = worldOf(make);
      const { leases } = world.backend;

      // 501 forks where 0..499 share t-wide and z-last is on page 2 after lexicographical sort
      await claimed(world, "f0");
      for (let i = 0; i < 500; i += 1)
        await claimed(world, `w${String(i)}`, "f0", {
          ownerId: `o-w${String(i)}`,
          threadId: "t-wide",
        });
      await claimed(world, "z-last", "f0", { ownerId: "o-last", threadId: "t-last" });
      const wideReport = await eraseDataIn(world.surface, { threadId: "t-f0" }, NO_WAIT);
      expect(wideReport.forks.map((f) => f.threadId)).toContain("t-last");

      // chain a <- b (bare) <- c
      const bareWorld = worldOf(make);
      await claimed(bareWorld, "a");
      await claimed(bareWorld, "b", "a", {});
      await claimed(bareWorld, "c", "b");
      const bareReport = await eraseDataIn(bareWorld.surface, { threadId: "t-a" }, NO_WAIT);
      expect(bareReport.forks.map((f) => f.threadId)).toContain("t-c");
      expect(await erasedRoots(bareWorld)).toContain("b");

      // tenant erasure skips forksOf even when trees and forks exist
      const tenantWorld = worldOf(make);
      await claimed(tenantWorld, "t-root");
      await claimed(tenantWorld, "t-fork", "t-root");
      const forksSpy = vi.spyOn(tenantWorld.backend.leases, "forksOf");
      await eraseDataIn(tenantWorld.surface, { tenantId: TENANT }, NO_WAIT);
      expect(forksSpy).not.toHaveBeenCalled();

      // lookedForks and latestForkMarkedAt unit assertions
      const unitWorld = worldOf(make);
      const jobSpy = vi.spyOn(unitWorld.surface.leases, "erasureJobOf");
      expect(
        await lookedForks(unitWorld.surface, [
          { threadId: "t-none", isErased: false },
          { threadId: "t-gone", jobId: "gone", isErased: false },
        ]),
      ).toStrictEqual([
        { threadId: "t-none", isErased: false },
        { threadId: "t-gone", jobId: "gone", isErased: false },
      ]);
      expect(jobSpy).toHaveBeenCalledTimes(1);

      const mkJob = async (jobId: string, markedAt?: number) => {
        await unitWorld.backend.leases.openErasure({
          jobId,
          selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: `th-${jobId}` },
          options: "{}",
        });
        const c = await unitWorld.backend.leases.claimErasure(jobId, minutes(1));
        if (c === undefined) throw new Error("expected claim");
        await unitWorld.backend.leases.saveErasureState(
          c,
          {
            status: ErasureStatus.Erasing,
            state: JSON.stringify({
              cancelled: 0,
              stores: {},
              unfinishedUndo: [],
              ...(markedAt === undefined ? {} : { markedAt }),
            }),
          },
          minutes(1),
        );
      };
      await mkJob("j-200", 200);
      await mkJob("j-500", 500);
      await mkJob("j-100", 100);
      await mkJob("j-none");
      expect(
        await latestForkMarkedAt(unitWorld.surface, [
          { threadId: "t-no-id", isErased: false },
          { threadId: "t-missing", jobId: "missing", isErased: false },
          { threadId: "th-j-200", jobId: "j-200", isErased: false },
          { threadId: "th-j-500", jobId: "j-500", isErased: false },
          { threadId: "th-j-100", jobId: "j-100", isErased: false },
          { threadId: "th-j-none", jobId: "j-none", isErased: false },
        ]),
      ).toBe(500);
    });

    it("deduplicates bare forks and own forks, handles missing fork jobId, abandon follow errors, and actor/erased forks", async () => {
      // bare fork deduplication across sibling sharing threadId
      const dedupWorld = worldOf(make);
      await claimed(dedupWorld, "a", undefined, { ownerId: "ann", threadId: "t-a" });
      await claimed(dedupWorld, "b", "a", {});
      await claimed(dedupWorld, "a-bob", "a", { ownerId: "bob", threadId: "t-a" });
      const bCalls: string[] = [];
      const origForks = dedupWorld.backend.leases.forksOf.bind(dedupWorld.backend.leases);
      vi.spyOn(dedupWorld.backend.leases, "forksOf").mockImplementation((src, page) => {
        bCalls.push(src.rootExecutionId);
        return origForks(src, page);
      });
      await forksReached(dedupWorld.surface, {
        kind: ErasureKind.Owner,
        tenantId: TENANT,
        ownerId: "ann",
      });
      expect(bCalls.filter((id) => id === "b")).toHaveLength(1);

      // pre-existing Erasing job with missing fork jobId and no forks on leaf
      const resumeWorld = worldOf(make);
      await claimed(resumeWorld, "a");
      await claimed(resumeWorld, "b", "a");
      await resumeWorld.backend.leases.openErasure({
        jobId: "src-job",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-a" },
        options: "{}",
      });
      const srcClaimed = await resumeWorld.backend.leases.claimErasure("src-job", minutes(1));
      if (srcClaimed === undefined) throw new Error("expected claim");
      await resumeWorld.backend.leases.saveErasureState(
        srcClaimed,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
            forks: [{ threadId: "t-b", jobId: "gone", isErased: false }],
          }),
        },
        minutes(1),
      );
      await resumeWorld.backend.clock.advance(minutes(2));
      const resumedReport = await eraseDataIn(resumeWorld.surface, { threadId: "t-a" }, NO_WAIT);
      expect(resumedReport.status).toBe(EraseStatus.Completed);
    });

    it("handles abandon follow errors, actor/erased forks, and abandonUndo on partial forks", async () => {
      // abandonFollowed swallows ErasureAbandonNotKeptError and rethrows unexpected errors
      const followWorld = worldOf(make);
      await claimed(followWorld, "a");
      await claimed(followWorld, "b", "a");
      const openFork = await followWorld.backend.leases.openErasure({
        jobId: "fork-open",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-b" },
        options: "{}",
      });
      await followWorld.backend.leases.claimErasure(openFork.jobId, minutes(1));
      const followReport = await eraseDataIn(
        followWorld.surface,
        { threadId: "t-a" },
        { ...NO_WAIT, abandonUndo: true },
      );
      expect(followReport.status).toBe(EraseStatus.WaitingForForks);

      const errWorld = worldOf(make);
      await claimed(errWorld, "a");
      await claimed(errWorld, "b", "a");
      const errFork = await errWorld.backend.leases.openErasure({
        jobId: "fork-err",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-b" },
        options: "{}",
      });
      const origClaim = errWorld.backend.leases.claimErasure.bind(errWorld.backend.leases);
      let failedOnce = false;
      vi.spyOn(errWorld.backend.leases, "claimErasure").mockImplementation((id, ttl) => {
        if (id === errFork.jobId && !failedOnce) {
          failedOnce = true;
          return Promise.reject(new Error("abandon failed"));
        }
        return origClaim(id, ttl);
      });
      await expect(
        eraseDataIn(errWorld.surface, { threadId: "t-a" }, { ...NO_WAIT, abandonUndo: true }),
      ).rejects.toThrow("abandon failed");

      // erase-run: resume already-isOwnErased source skips redundant forksOf reread; skips erased fork, missing jobId, and actor job
      const runWorld = worldOf(make);
      await claimed(runWorld, "a");
      await claimed(runWorld, "b", "a");
      await claimed(runWorld, "c", "a");
      await claimed(runWorld, "act", "a", { ownerId: "o-act", threadId: "t-actor" });
      await runWorld.backend.leases.openErasure({
        jobId: "j-b-done",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-b" },
        options: "{}",
      });
      const bc = await runWorld.backend.leases.claimErasure("j-b-done", minutes(1));
      if (bc === undefined) throw new Error("expected claim");
      await runWorld.backend.leases.saveErasureState(
        bc,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
          }),
        },
        minutes(1),
      );
      await runWorld.backend.leases.openErasure({
        jobId: "j-actor",
        selector: { kind: ErasureKind.Actor, tenantId: TENANT, lookupHash: "h1" },
        options: "{}",
      });
      await runWorld.backend.leases.openErasure({
        jobId: "j-src",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-a" },
        options: "{}",
      });
      const sc = await runWorld.backend.leases.claimErasure("j-src", minutes(1));
      if (sc === undefined) throw new Error("expected claim");
      await runWorld.backend.leases.saveErasureState(
        sc,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
            forks: [
              { threadId: "t-b", jobId: "j-b-done", isErased: false },
              { threadId: "t-no-job", isErased: false },
              { threadId: "t-actor", jobId: "j-actor", isErased: false },
            ],
          }),
        },
        minutes(1),
      );
      await runWorld.backend.clock.advance(minutes(2));
      const claimCalls: string[] = [];
      const origRunClaim = runWorld.backend.leases.claimErasure.bind(runWorld.backend.leases);
      vi.spyOn(runWorld.backend.leases, "claimErasure").mockImplementation((id, ttl) => {
        claimCalls.push(id);
        return origRunClaim(id, ttl);
      });
      const forksSpy2 = vi.spyOn(runWorld.backend.leases, "forksOf");
      expect((await eraseDataIn(runWorld.surface, { threadId: "t-a" }, NO_WAIT)).status).toBe(
        EraseStatus.WaitingForForks,
      );
      expect(claimCalls).not.toContain("j-b-done");
      expect(claimCalls).not.toContain(undefined);
      expect(claimCalls).toContain("j-actor");
      expect(runWorld.store.asked).toStrictEqual(["t-a", "t-c"]);
      expect(forksSpy2).toHaveBeenCalled();

      // openedForks initializes isErased: false when source store fails
      const failWorld = worldOf(make);
      await claimed(failWorld, "a");
      await claimed(failWorld, "b", "a");
      failWorld.store.down.add("t-a");
      await expect(eraseDataIn(failWorld.surface, { threadId: "t-a" }, NO_WAIT)).rejects.toThrow(
        "the row cannot be read",
      );
      const [savedSrc] = await failWorld.backend.leases.unfinishedErasures(5);
      expect(progressOf(savedSrc?.state ?? "").forks?.[0]?.isErased).toBe(false);

      // pre-#1621 Erasing job with no forks array completes directly
      const legacyWorld = worldOf(make);
      await legacyWorld.backend.leases.openErasure({
        jobId: "legacy-job",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-legacy" },
        options: "{}",
      });
      const lc = await legacyWorld.backend.leases.claimErasure("legacy-job", minutes(1));
      if (lc === undefined) throw new Error("expected claim");
      await legacyWorld.backend.leases.saveErasureState(
        lc,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({ cancelled: 0, stores: {}, unfinishedUndo: [] }),
        },
        minutes(1),
      );
      await legacyWorld.backend.clock.advance(minutes(2));
      expect(
        (await eraseDataIn(legacyWorld.surface, { threadId: "t-legacy" }, NO_WAIT)).status,
      ).toBe(EraseStatus.Completed);

      // abandonUndo added on source with one erased fork and one running fork
      const abWorld = worldOf(make);
      await claimed(abWorld, "a");
      await claimed(abWorld, "b", "a");
      await claimed(abWorld, "c", "a");
      abWorld.control.running.add("c");
      const abFirst = await eraseDataIn(abWorld.surface, { threadId: "t-a" }, NO_WAIT);
      expect(abFirst.status).toBe(EraseStatus.WaitingForForks);
      const abBefore = abWorld.backend.clock.now().getTime();
      expect(abWorld.backend.clock.now().getTime()).toBe(abBefore);
      await eraseDataIn(
        { ...abWorld.surface, runsJobs: false },
        { threadId: "t-a" },
        { ...NO_WAIT, abandonUndo: true },
      );
      for (let i = 0; i < 4; i += 1) await sweptLater(abWorld);
      expect((await erasureStatusIn(abWorld.surface, abFirst.jobId))?.status).toBe(
        EraseStatus.Completed,
      );
    });

    it("walks each in-scope and out-of-scope fork once and ignores isOwnErased on non-erasing fork jobs", async () => {
      // owner scope with fork owned by same owner: fork tree is walked once, not re-pushed into sources
      const ownWorld = worldOf(make);
      await claimed(ownWorld, "a1", undefined, { ownerId: "ann", threadId: "t-a1" });
      await claimed(ownWorld, "a2", "a1", { ownerId: "ann", threadId: "t-a2" });
      const ownCalls: string[] = [];
      const origOwnForks = ownWorld.backend.leases.forksOf.bind(ownWorld.backend.leases);
      vi.spyOn(ownWorld.backend.leases, "forksOf").mockImplementation((src, page) => {
        ownCalls.push(src.rootExecutionId);
        return origOwnForks(src, page);
      });
      await forksReached(ownWorld.surface, {
        kind: ErasureKind.Owner,
        tenantId: TENANT,
        ownerId: "ann",
      });
      expect(ownCalls.filter((id) => id === "a2")).toHaveLength(1);

      // thread scope with out-of-scope fork thread: fork tree is walked once via its added thread scope
      const threadWorld = worldOf(make);
      await claimed(threadWorld, "s1", undefined, { ownerId: "ann", threadId: "t-s" });
      await claimed(threadWorld, "f1", "s1", { ownerId: "bob", threadId: "t-f" });
      const threadCalls: string[] = [];
      const origThreadForks = threadWorld.backend.leases.forksOf.bind(threadWorld.backend.leases);
      vi.spyOn(threadWorld.backend.leases, "forksOf").mockImplementation((src, page) => {
        threadCalls.push(src.rootExecutionId);
        return origThreadForks(src, page);
      });
      await forksReached(threadWorld.surface, {
        kind: ErasureKind.Thread,
        tenantId: TENANT,
        threadId: "t-s",
      });
      expect(threadCalls.filter((id) => id === "f1")).toHaveLength(1);

      // a Cancelled job carrying isOwnErased: true in state JSON must not report isErased: true
      const cancelWorld = worldOf(make);
      await cancelWorld.backend.leases.openErasure({
        jobId: "j-cancelled",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-c" },
        options: "{}",
      });
      const cc = await cancelWorld.backend.leases.claimErasure("j-cancelled", minutes(1));
      if (cc === undefined) throw new Error("expected claim");
      await cancelWorld.backend.leases.saveErasureState(
        cc,
        {
          status: ErasureStatus.Cancelled,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
          }),
        },
        minutes(1),
      );
      expect(
        await lookedForks(cancelWorld.surface, [
          { threadId: "t-c", jobId: "j-cancelled", isErased: false },
        ]),
      ).toStrictEqual([{ threadId: "t-c", jobId: "j-cancelled", isErased: false }]);
    });

    it("skips fork entries without jobId in takenForks and skips redundant ownErased reread when isOwnErased is already true", async () => {
      const world = worldOf(make);
      await claimed(world, "a");
      await world.backend.leases.openErasure({
        jobId: "j-parent",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-a" },
        options: "{}",
      });
      const pc = await world.backend.leases.claimErasure("j-parent", minutes(1));
      if (pc === undefined) throw new Error("expected claim");
      await world.backend.leases.saveErasureState(
        pc,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
            forks: [{ threadId: "t-no-job", isErased: false }],
          }),
        },
        minutes(1),
      );
      await world.backend.clock.advance(minutes(2));
      const claimCalls: (string | undefined)[] = [];
      const origClaim = world.backend.leases.claimErasure.bind(world.backend.leases);
      vi.spyOn(world.backend.leases, "claimErasure").mockImplementation((id, ttl) => {
        claimCalls.push(id);
        return origClaim(id, ttl);
      });
      const saveCalls: string[] = [];
      const origSave = world.backend.leases.saveErasureState.bind(world.backend.leases);
      vi.spyOn(world.backend.leases, "saveErasureState").mockImplementation((job, next, ttl) => {
        saveCalls.push(`${job.jobId}:${next.status}:${next.state}`);
        return origSave(job, next, ttl);
      });
      const aForksCalls: string[] = [];
      const origForks = world.backend.leases.forksOf.bind(world.backend.leases);
      vi.spyOn(world.backend.leases, "forksOf").mockImplementation((src, page) => {
        aForksCalls.push(src.rootExecutionId);
        return origForks(src, page);
      });
      const report = await eraseDataIn(world.surface, { threadId: "t-a" }, NO_WAIT);
      expect(report.status).toBe(EraseStatus.WaitingForForks);
      expect(claimCalls).not.toContain(undefined);
      // ownErased skips its second openedForks reread and redundant isOwnErased save (only erasing + store + waits save, and forksOf runs twice total: ownErased + followed)
      const ownErasedSaves = saveCalls.filter((entry) => entry.includes('"isOwnErased":true'));
      expect(ownErasedSaves).toHaveLength(3);
      expect(aForksCalls.filter((id) => id === "a")).toHaveLength(2);
    });

    it("settles own and held forks with exact mark comparison, missing forks arrays, and lease release rules", async () => {
      const emptyCensus = {
        total: 0,
        threads: new Set<string>(),
        executions: [] as string[],
        notSelected: 0,
      };
      const baseTime = 1_000_000;
      const makeJob = async (
        world: ReturnType<typeof worldOf>,
        jobId: string,
        threadId: string,
        progress: Progress,
      ) => {
        await world.backend.leases.openErasure({
          jobId,
          selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId },
          options: "{}",
        });
        const c = await world.backend.leases.claimErasure(jobId, minutes(1));
        if (c === undefined) throw new Error("expected claim");
        await world.backend.leases.saveErasureState(
          c,
          { status: ErasureStatus.Erasing, state: JSON.stringify(progress) },
          minutes(1),
        );
        return c;
      };
      const waitedMs = async (
        ownMarkedAt: number | undefined,
        forkMarkedAt: number | undefined,
        opts: { ownMarked?: number; heldMarked?: number } = {},
      ): Promise<number> => {
        const world = worldOf(make);
        let nowMs = baseTime;
        let monoMs = 5_000;
        let slept = 0;
        const clock = {
          now: () => new Date(nowMs),
          monotonicNow: () => monoMs,
          sleep: (ms: Milliseconds) => {
            if (slept > EXECUTION_LEASE * 2) throw new Error("bounded sleep exceeded");
            slept += ms;
            monoMs += ms;
            nowMs += ms;
            return Promise.resolve();
          },
        };
        const forks =
          forkMarkedAt === undefined
            ? []
            : [{ threadId: "t-fork", jobId: "j-fork", isErased: true }];
        if (forkMarkedAt !== undefined) {
          await makeJob(world, "j-fork", "t-fork", {
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            markedAt: forkMarkedAt,
            isOwnErased: true,
          });
        }
        const ownProgress: Progress = {
          cancelled: 0,
          stores: {},
          unfinishedUndo: [],
          isOwnErased: true,
          ...(ownMarkedAt === undefined ? {} : { markedAt: ownMarkedAt }),
          ...(forks.length === 0 ? {} : { forks }),
        };
        const ownJob = await makeJob(world, "j-own", "t-own", ownProgress);
        const own: HeldJob = {
          job: ownJob,
          scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-own" },
          progress: ownProgress,
          marked: opts.ownMarked ?? 1_000,
        };
        const held: HeldJob[] =
          opts.heldMarked === undefined
            ? []
            : [
                {
                  job: await makeJob(world, "j-held", "t-held", {
                    cancelled: 0,
                    stores: {},
                    unfinishedUndo: [],
                    isOwnErased: true,
                    forks: [],
                  }),
                  scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-held" },
                  progress: {
                    cancelled: 0,
                    stores: {},
                    unfinishedUndo: [],
                    isOwnErased: true,
                    forks: [],
                  },
                  marked: opts.heldMarked,
                },
              ];
        const surface: EraseSurface = { ...world.surface, clock };
        const report = await settled(surface, own, { found: emptyCensus, held, isLook: false });
        expect(report.status).toBe(EraseStatus.Completed);
        return slept;
      };

      // own markedAt set, no fork markedAt -> waits from own.marked (1000), elapsed 4000
      expect(await waitedMs(baseTime - 1_000, undefined)).toBe(EXECUTION_LEASE - 4_000);
      // fork markedAt > own markedAt -> jumps marked to max(1000, 5000) = 5000, waits full lease
      expect(await waitedMs(baseTime - 2_000, baseTime - 1_000)).toBe(EXECUTION_LEASE);
      // fork markedAt < own markedAt -> keeps own.marked (1000), elapsed 4000
      expect(await waitedMs(baseTime - 1_000, baseTime - 2_000)).toBe(EXECUTION_LEASE - 4_000);
      // fork markedAt === own markedAt -> keeps own.marked (1000), elapsed 4000
      expect(await waitedMs(baseTime - 1_000, baseTime - 1_000)).toBe(EXECUTION_LEASE - 4_000);
      // own markedAt undefined, fork markedAt set -> jumps marked to 5000, waits full lease
      expect(await waitedMs(undefined, baseTime - 1_000)).toBe(EXECUTION_LEASE);
      // both markedAt undefined -> isOver(undefined, now) is true, completes without sleeping
      expect(await waitedMs(undefined, undefined)).toBe(0);
      // held fork marked later than own -> uses max(1000, 5000) = 5000, waits full lease
      expect(
        await waitedMs(baseTime - 1_000, undefined, { ownMarked: 1_000, heldMarked: 5_000 }),
      ).toBe(EXECUTION_LEASE);

      // maxAt(undefined, forkMarkedAt) must return forkMarkedAt (not NaN) when lease+skew elapsed
      const overWorld = worldOf(make);
      const forkMark = baseTime - (EXECUTION_LEASE + TREE_CLOCK_SKEW_MARGIN);
      await makeJob(overWorld, "j-fork-over", "t-fork-over", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        markedAt: forkMark,
        isOwnErased: true,
      });
      const overProgress: Progress = {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        isOwnErased: true,
        forks: [{ threadId: "t-fork-over", jobId: "j-fork-over", isErased: true }],
      };
      const overJob = await makeJob(overWorld, "j-over", "t-over", overProgress);
      const overSurface: EraseSurface = {
        ...overWorld.surface,
        clock: {
          now: () => new Date(baseTime),
          monotonicNow: () => 5_000,
          sleep: () => Promise.reject(new Error("must not sleep when wait is over")),
        },
      };
      const overReport = await settled(
        overSurface,
        {
          job: overJob,
          scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-over" },
          progress: overProgress,
          marked: 1_000,
        },
        { found: emptyCensus, held: [], isLook: true },
      );
      expect(overReport.status).toBe(EraseStatus.Completed);

      // settledFork with undefined progress.forks completes; with unerased grandchild fork stays erasing;
      // with allForksErased && !isWaitOver does not double-save givenBack
      const forkWorld = worldOf(make);
      const grandchild = await makeJob(forkWorld, "j-grand", "t-grand", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
      });
      const heldNoForks = await makeJob(forkWorld, "j-held-none", "t-held-none", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        isOwnErased: true,
      });
      const heldGrand = await makeJob(forkWorld, "j-held-grand", "t-held-grand", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        isOwnErased: true,
        forks: [{ threadId: "t-grand", jobId: grandchild.jobId, isErased: false }],
      });
      const heldWaiting = await makeJob(forkWorld, "j-held-wait", "t-held-wait", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        isOwnErased: true,
        markedAt: baseTime - 1_000,
        forks: [],
      });
      const waitingOwn = await makeJob(forkWorld, "j-parent-wait", "t-parent-wait", {
        cancelled: 0,
        stores: {},
        unfinishedUndo: [],
        isOwnErased: true,
        forks: [{ threadId: "t-other", isErased: false }],
      });
      const saveCounts = new Map<string, number>();
      const origForkSave = forkWorld.backend.leases.saveErasureState.bind(forkWorld.backend.leases);
      vi.spyOn(forkWorld.backend.leases, "saveErasureState").mockImplementation(
        (job, next, ttl) => {
          saveCounts.set(job.jobId, (saveCounts.get(job.jobId) ?? 0) + 1);
          return origForkSave(job, next, ttl);
        },
      );
      const forkSurface: EraseSurface = {
        ...forkWorld.surface,
        clock: {
          now: () => new Date(baseTime),
          monotonicNow: () => 5_000,
          sleep: () => Promise.reject(new Error("must not sleep in look")),
        },
      };
      const parentReport = await settled(
        forkSurface,
        {
          job: waitingOwn,
          scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-parent-wait" },
          progress: {
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
            forks: [{ threadId: "t-other", isErased: false }],
          },
          marked: 1_000,
        },
        {
          found: emptyCensus,
          isLook: true,
          held: [
            {
              job: heldNoForks,
              scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-held-none" },
              progress: { cancelled: 0, stores: {}, unfinishedUndo: [], isOwnErased: true },
              marked: 1_000,
            },
            {
              job: heldGrand,
              scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-held-grand" },
              progress: {
                cancelled: 0,
                stores: {},
                unfinishedUndo: [],
                isOwnErased: true,
                forks: [{ threadId: "t-grand", jobId: grandchild.jobId, isErased: false }],
              },
              marked: 1_000,
            },
            {
              job: heldWaiting,
              scope: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-held-wait" },
              progress: {
                cancelled: 0,
                stores: {},
                unfinishedUndo: [],
                isOwnErased: true,
                markedAt: baseTime - 1_000,
                forks: [],
              },
              marked: 1_000,
            },
          ],
        },
      );
      expect(parentReport.status).toBe(EraseStatus.WaitingForForks);
      expect((await forkWorld.backend.leases.erasureJobOf("j-held-none"))?.status).toBe(
        ErasureStatus.Completed,
      );
      expect((await forkWorld.backend.leases.erasureJobOf("j-held-grand"))?.status).toBe(
        ErasureStatus.Erasing,
      );
      // holdersStopped saves once with RELEASED; settledFork must not call givenBack a second time
      expect(saveCounts.get("j-held-wait")).toBe(1);
    });
  },
);
