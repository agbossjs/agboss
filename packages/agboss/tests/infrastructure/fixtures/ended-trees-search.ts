/**
 * A seeded random search over the sweep of ended leases and the GC of fence rows (#1689, the re-review's own, kept): two
 * instances with skewed clocks, workers of a root and of its remote child and grandchild, zombies, processes that die between
 * two store calls, holds, cancels, pauses, an erasure, both sweeps and their budgets — every store call waits for the seed's
 * schedule. What must hold: no token is handed out twice, no tree is taken or written after it was collected or erased, no
 * tree is collected while a store holds its data, and no live tree is barred. A failure names its seed and its steps.
 */
import { eraseDataIn } from "../../../src/app/erase-data.js";
import { ErasureError } from "../../../src/app/erase-scope.js";
import { EraseStatus } from "../../../src/app/erase-types.js";
import { InterruptMode } from "../../../src/app/interrupt-types.js";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../../src/infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import {
  anyHoldsDataOf,
  isTreeDataProbe,
  type ProbedTree,
} from "../../../src/infrastructure/tree-data-probe.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import type { Case } from "../../../src/testing/contracts/erasure-world.js";
import { eachOf } from "../../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { keyOf } from "../../../src/testing/contracts/fenced-effect-data.js";
import { probedOf } from "../../../src/testing/contracts/tree-data-probe-world.js";
import { days, hours, minutes, seconds } from "../../../src/units/index.js";
import { Schedule } from "./ended-trees-schedule.js";

const T = "default";
const LEASE = seconds(30);
const HORIZON = hours(24);

/** What one tree of the model is: its record's status and its owner. */
interface Tree {
  status: "running" | "paused" | "ended";
  readonly owner: string;
}

/** What the seeds of a search did: a search that did none of it proves nothing. */
export interface Counts {
  sweptLeases: number;
  fencesGone: number;
  calledOff: number;
  erasures: number;
  crashes: number;
  writes: number;
  refusedWrites: number;
  takes: number;
  refusedTakes: number;
  liveChecked: number;
}
export const newCounts = (): Counts => ({
  ...{ sweptLeases: 0, fencesGone: 0, calledOff: 0, erasures: 0, crashes: 0 },
  ...{ writes: 0, refusedWrites: 0, takes: 0, refusedTakes: 0, liveChecked: 0 },
});

/** One seed's options: the second instance's lease store with its clock `skew` off, and a sabotage that must be found. */
export interface SearchOptions {
  readonly counts: Counts;
  readonly second: (skew: number) => Promise<ExecutionLeaseRepository>;
  /** Clears what the sweeps keep of the trees' ends in the middle of the search: a token starts over at 1. */
  readonly forget?: ((leases: ExecutionLeaseRepository) => void) | undefined;
}

/** The executions of a tree: its root, a child and a grandchild. */
const partsOf = (root: string): readonly [string, string, string] => [
  root,
  `${root}/c`,
  `${root}/c/g`,
];
const treeOf = (rootExecutionId: string): ExecutionTree => ({ tenantId: T, rootExecutionId });

/** How often an erasure that lost its lease or waits for running work is asked for in one seed. */
const ERASURE_ASKS = 10;

/** The model of one seed: what it knows of the trees, and the processes that move them. */
class EndedTreesSearch {
  readonly #trees = new Map<string, Tree>();
  /** The highest token ever granted, by execution. */
  readonly #top = new Map<string, number>();
  readonly #retired = new Set<string>();
  readonly #erasedOwners = new Set<string>();
  readonly #leases: readonly [ExecutionLeaseRepository, ExecutionLeaseRepository];
  readonly #live: string | undefined;
  readonly #stores: Case["world"]["stores"];
  #effects = 0;

  constructor(
    private readonly world: Case,
    private readonly at: Schedule,
    private readonly counts: Counts,
    second: { readonly leases: ExecutionLeaseRepository; readonly skew: number },
  ) {
    this.#stores = world.world.stores;
    this.#leases = [this.#stores.leases, second.leases];
    this.skew = second.skew;
    // this one never ends: it is only ever paused
    this.#live = at.pick<string | undefined>(undefined, "r1", "r2", "r3");
    for (const store of this.#leases) this.#gateServed(store);
  }

  private readonly skew: number;

  get #executionTrees() {
    const { executionTrees } = this.#stores;
    if (executionTrees === undefined) throw new Error("the world has tree keys");
    return executionTrees;
  }

  get #fencedEffects() {
    const { fencedEffects } = this.#stores;
    if (fencedEffects === undefined) throw new Error("the world has fenced effects");
    return fencedEffects;
  }

  /** Each served group of the SQLite sweeps is a step of its own. */
  #gateServed(store: ExecutionLeaseRepository): void {
    const connection: unknown = Reflect.get(store, "connection");
    if (!(connection instanceof SqliteConnection)) return;
    const serve = connection.serve.bind(connection);
    connection.serve = <W>(work: () => W, options?: Parameters<typeof serve>[1]) =>
      this.at.gate(true).then((): Promise<Awaited<W>> => serve(work, options));
  }

  #topOf(id: string): number {
    return this.#top.get(id) ?? 0;
  }

  async #located() {
    const page = await this.at.atOnce(() =>
      this.#stores.leases.treesOfScope({ kind: ErasureKind.Tenant, tenantId: T }, { limit: 1000 }),
    );
    return page.items;
  }

  /** Whether the tree's fence row went. */
  async #isGone(root: string): Promise<boolean> {
    const located = await this.#located();
    return !located.some((one) => one.rootExecutionId === root && one.ownerId !== undefined);
  }

  /** Three trees: `r1` and `r2` are siblings of one owner's thread, `r3` is another owner's. */
  async open(): Promise<void> {
    for (const [root, owner, threadId] of [
      ["r1", "o-1", "t-r1"],
      ["r2", "o-1", "t-r1"],
      ["r3", "o-2", "t-r3"],
    ] as const) {
      this.#trees.set(root, { status: "running", owner });
      for (const executionId of partsOf(root))
        await this.at.atOnce(() =>
          this.#stores.leases.claimExecutionId({
            ...{ tenantId: T, executionId, rootExecutionId: root },
            ...(executionId === root ? { ownerId: owner, threadId } : {}),
          }),
        );
    }
  }

  async worker(root: string, id: string, by: 0 | 1): Promise<void> {
    const lease = this.at.gated(this.#leases[by]);
    const taken = await lease.acquire(T, id, LEASE);
    if (taken === undefined) {
      this.counts.refusedTakes += 1;
      return;
    }
    this.counts.takes += 1;
    this.at.log.push(`take ${id}@${String(taken.token)} by ${String(by)}`);
    if (taken.token <= this.#topOf(id))
      this.at.problems.push(
        `token of ${id} went ${String(this.#topOf(id))} -> ${String(taken.token)}`,
      );
    this.#top.set(id, Math.max(this.#topOf(id), taken.token));
    if (await this.#isGone(root)) this.at.problems.push(`${id} taken after its tree was collected`);
    for (let steps = Math.floor(this.at.random() * 4); steps > 0; steps -= 1)
      await this.#write(root, id, taken);
    await this.#end(root, { id, lease, taken, by });
  }

  /** One write of a step: a fenced effect or a tree key. */
  async #write(root: string, id: string, taken: ExecutionLease): Promise<void> {
    const isEffect = this.at.random() < 0.5;
    try {
      if (isEffect) await this.#effect(root, id, taken);
      else
        await this.at
          .gated(this.#executionTrees)
          .saveIfAbsentInTree(treeOf(root), `k-${String(this.at.random())}`, "personal");
    } catch (error) {
      // a fence or an erasure refuses; any other error is the search's or the store's fault, never a refusal
      if (!/Erasure|Erased|Fenced/u.test(String(error))) throw error;
      this.counts.refusedWrites += 1;
      return;
    }
    this.counts.writes += 1;
    const what = `${isEffect ? "effect" : "tree key"} of ${id} written after its`;
    if (await this.#isGone(root)) this.at.problems.push(`${what} tree was collected`);
    if (this.#erasedOwners.has(this.#trees.get(root)?.owner ?? ""))
      this.at.problems.push(`${what} owner was erased`);
  }

  async #effect(root: string, id: string, taken: ExecutionLease): Promise<void> {
    this.#effects += 1;
    const { holderInstanceId } = taken;
    await this.at.gated(this.#fencedEffects).runOnce(
      effectKeyForTesting(keyOf(taken, "charge", `${id}:${String(this.#effects)}`), {
        rootExecutionId: root,
        expiresAt: new Date(this.world.clock.now().getTime() + hours(1)),
        ...(this.at.random() < 0.5 ? { holderInstanceId } : {}),
      }),
      // looked at inside the write, behind its fence: once the call has answered, the lease may rightly have moved on
      () => {
        if (taken.token < this.#topOf(id))
          this.at.problems.push(
            `stale write of ${id}@${String(taken.token)}, latest ${String(this.#topOf(id))}`,
          );
        return "receipt";
      },
    );
  }

  /** How the worker leaves: it dies holding the lease, or gives it up — a root's record moves first, under its live lease. */
  async #end(
    root: string,
    held: {
      readonly id: string;
      readonly lease: ExecutionLeaseRepository;
      readonly taken: ExecutionLease;
      readonly by: 0 | 1;
    },
  ): Promise<void> {
    const { id, lease, taken, by } = held;
    const end = this.at.random();
    if (end < 0.15) return;
    if (id !== root) {
      if (end < 0.35) {
        await lease.retire(taken);
        this.#retired.add(id);
      } else await lease.release(taken);
      return;
    }
    await this.at.gate(false);
    const isHeld = await this.at.atOnce(() => this.#leases[by].renew(taken, LEASE));
    if (isHeld === undefined) return;
    await this.#recorded(root, end);
    await lease.release(taken);
  }

  async #recorded(root: string, end: number): Promise<void> {
    const tree = this.#trees.get(root);
    if (tree === undefined) return;
    if (tree.status !== "ended")
      tree.status = root !== this.#live && end < 0.4 ? "ended" : "paused";
    this.at.log.push(`${root} ${tree.status}`);
    if (tree.status === "ended") await this.#treeKeysGone(root).catch(() => undefined);
  }

  #treeKeysGone(root: string): Promise<unknown> {
    return this.at.gated(this.#executionTrees).deleteAllInTree(treeOf(root));
  }

  /** The horizon by the clock of instance `by`. */
  #cutoffOf(by: 0 | 1): Date {
    return new Date(this.world.clock.now().getTime() + (by === 1 ? this.skew : 0) - HORIZON);
  }

  async sweeper(by: 0 | 1): Promise<void> {
    await this.at.gate(true);
    const swept = await this.#leases[by].deleteEndedTreeMetadataBefore(
      this.#cutoffOf(by),
      this.at.pick(1, 3, 100),
      async ({ rootExecutionId }) => {
        await this.at.gate(true);
        const tree = this.#trees.get(rootExecutionId);
        const isEnded = tree === undefined || tree.status === "ended";
        // the answer is on its way
        await this.at.gate(true);
        return isEnded;
      },
      this.at.pick<(() => boolean) | undefined>(
        undefined,
        () => true,
        () => this.at.random() < 0.3,
      ),
    );
    this.counts.sweptLeases += swept.length;
  }

  /** What the stores answer the GC, each asked in a step of its own. */
  async #holds(tree: ProbedTree): Promise<boolean> {
    for (const store of Object.values(probedOf(this.#stores))) {
      await this.at.gate(true);
      if (!isTreeDataProbe(store) || !(await store.holdsDataOf(tree))) continue;
      await this.at.gate(true);
      this.counts.calledOff += 1;
      return true;
    }
    await this.at.gate(true);
    return false;
  }

  async collector(by: 0 | 1): Promise<void> {
    await this.at.gate(true);
    const gone =
      (await this.#leases[by].deleteCollectableFencesBefore?.(
        this.#cutoffOf(by),
        this.at.pick(1, 3, 100),
        eachOf((tree) => this.#holds(tree)),
        this.at.pick<(() => boolean) | undefined>(
          undefined,
          () => false,
          () => this.at.random() < 0.5,
        ),
      )) ?? [];
    this.counts.fencesGone += gone.length;
    for (const { rootExecutionId } of gone) {
      this.at.log.push(`collected ${rootExecutionId}`);
      if (await this.#hasData(rootExecutionId))
        this.at.problems.push(`${rootExecutionId} was collected while a store holds its data`);
      const status = this.#trees.get(rootExecutionId)?.status;
      if (status !== "ended")
        this.at.problems.push(`${rootExecutionId} collected while ${String(status)}`);
    }
  }

  #hasData(root: string): Promise<boolean> {
    return this.at.atOnce(() =>
      anyHoldsDataOf(probedOf(this.#stores), { ...treeOf(root), executionIds: partsOf(root) }),
    );
  }

  async operator(root: string): Promise<void> {
    const act = this.at.pick("hold", "cancel", "pause", "unpause");
    const wasGone = await this.#isGone(root);
    // a refused act wrote nothing
    await this.#marked(root, act).catch(() => undefined);
    if (wasGone && !(await this.#isGone(root)))
      this.at.problems.push(`${act} brought the fence row of ${root} back`);
  }

  async #marked(root: string, act: "hold" | "cancel" | "pause" | "unpause"): Promise<void> {
    const tree = treeOf(root);
    const lease = this.at.gated(this.#leases[0]);
    if (act === "cancel") await lease.requestCancel(tree);
    else if (act === "pause") await lease.requestPause(tree, { mode: InterruptMode.AfterStep });
    else if (act === "unpause") await lease.unpause(tree);
    else {
      await lease.raiseFrameworkHold(tree, {
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "b",
      });
      if (this.at.random() >= 0.8) return;
      await lease.latchHoldLift(tree).catch(() => undefined);
      await lease.clearFrameworkHold(tree);
    }
  }

  async eraser(ownerId: string): Promise<void> {
    const surface = this.world.surface();
    const stores = Object.entries(surface.stores).map(([name, store]) => [
      name,
      this.at.gated(store),
    ]);
    const gated = {
      ...surface,
      leases: this.at.gated(surface.leases),
      stores: Object.fromEntries(stores) as typeof surface.stores,
    };
    for (let asks = 1; ; asks += 1)
      try {
        const report = await eraseDataIn(gated, { tenantId: T, ownerId });
        if (report.status === EraseStatus.Completed) break;
        if (asks === ERASURE_ASKS) return;
      } catch (error) {
        // time jumps here, so the job's lease runs out between two steps: refused with "call it again", as its caller then does
        const isTakenOver = error instanceof ErasureError && error.code === ErasureError.code;
        if (!isTakenOver || asks === ERASURE_ASKS) throw error;
      }
    this.#erasedOwners.add(ownerId);
    this.counts.erasures += 1;
    this.at.log.push(`erased ${ownerId}`);
  }

  /** The other expiries of the retention: old receipts, and the tree keys of ended trees. */
  expiries(): void {
    this.at.start(this.at.gated(this.#fencedEffects).deleteExpired(this.world.clock.now()));
    for (const [root, tree] of this.#trees)
      if (tree.status === "ended") this.at.start(this.#treeKeysGone(root));
  }

  /** Everything is quiet: a tree that can still go on is taken, whatever slept; an ended one is as its rows say. */
  async close(): Promise<void> {
    for (const [root, tree] of this.#trees) {
      const isGone = await this.#isGone(root);
      const located = await this.#located();
      const isErased = located.some((one) => one.rootExecutionId === root && one.isErased);
      if (isGone && (await this.#hasData(root)))
        this.at.problems.push(`${root} was collected and a store holds its data`);
      const hasTreeKeys = await anyHoldsDataOf([this.#executionTrees], {
        ...treeOf(root),
        executionIds: partsOf(root),
      });
      if (this.#erasedOwners.has(tree.owner) && hasTreeKeys)
        this.at.problems.push(`${root} was erased and its tree keys are there`);
      await this.#lastTakes(root, tree, { isGone, isErased });
    }
  }

  /** At the end every execution of a tree that still goes on is taken; none of a collected one is. */
  async #lastTakes(
    root: string,
    tree: Tree,
    { isGone, isErased }: { readonly isGone: boolean; readonly isErased: boolean },
  ): Promise<void> {
    for (const id of partsOf(root)) {
      const taken = await this.#stores.leases.acquire(T, id, LEASE);
      this.#takenAtTheEnd(id, taken, isGone);
      if (tree.status === "ended" || this.#retired.has(id) || isErased) continue;
      this.counts.liveChecked += 1;
      if (taken === undefined) this.at.problems.push(`BARRED: ${id} of a ${tree.status} tree`);
    }
  }

  #takenAtTheEnd(id: string, taken: ExecutionLease | undefined, isGone: boolean): void {
    if (taken === undefined) return;
    if (taken.token <= this.#topOf(id))
      this.at.problems.push(
        `at the end the token of ${id} went ${String(this.#topOf(id))} -> ${String(taken.token)}`,
      );
    if (isGone) this.at.problems.push(`at the end ${id} is taken after its collection`);
  }
}

/** One step's new process, or time passing. */
function moved(model: EndedTreesSearch, at: Schedule, step: number): void {
  const what = at.random();
  if (what < (step < 120 ? 0.16 : 0.05)) {
    const root = at.pick("r1", "r2", "r3");
    at.start(model.worker(root, at.pick(...partsOf(root)), at.pick<0 | 1>(0, 1)));
  } else if (what < 0.24) at.start(model.sweeper(at.pick<0 | 1>(0, 1)));
  else if (what < 0.33) at.start(model.collector(at.pick<0 | 1>(0, 1)));
  else if (what < 0.36) at.start(model.operator(at.pick("r1", "r2", "r3")));
  else if (what < 0.42)
    at.advance(at.pick<number>(seconds(1), seconds(31), hours(2), hours(25), hours(30), days(40)));
  else if (what < 0.47) model.expiries();
}

/** Runs one seed; throws what it found wrong, with the seed and what happened. */
export async function searched(
  world: Case,
  seed: number,
  { counts, second, forget }: SearchOptions,
): Promise<void> {
  const at = new Schedule(seed, world.clock);
  const skew = at.pick<number>(
    ...([0, 0, seconds(20), 0 - seconds(20)] as const),
    ...[minutes(10), 0 - minutes(10), hours(5)],
  );
  const model = new EndedTreesSearch(world, at, counts, { skew, leases: await second(skew) });
  await model.open();
  // about every second seed erases one of the owners, once
  const erasesAt = at.random() < 0.6 ? Math.floor(at.random() * 500) : undefined;
  for (let step = 0; step < 500 && at.problems.length === 0; step += 1) {
    moved(model, at, step);
    if (step === erasesAt) at.start(model.eraser(at.pick("o-1", "o-2")));
    await at.step();
    if (step === 130) forget?.(world.world.stores.leases);
  }
  await at.quiet();
  at.advance(days(1));
  await model.close();
  counts.crashes += at.crashes;
  if (at.problems.length > 0)
    throw new Error(`seed ${String(seed)}: ${at.problems.join("; ")}\n${at.log.join("\n")}`);
}
