/**
 * #786 AC2, over real applications: random operations on trees while no worker is alive — an answer, an operator's pause and
 * unpause, calls that die half way, a hold, a cancel, a holder's death, time passing a deadline — then the demand is read
 * from an ingress and a real worker starts. Two properties, for every seed: a demand of 0 means the worker finds nothing to
 * do, ever (no work sleeps for ever at zero pods); after the worker's sweeps the demand is 0 (nothing that rests keeps a
 * pool awake). The store-level search (`wake-demand.contract.test.ts`) proves the counts; this one proves the rules are the
 * worker's.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { randomOf } from "../../src/testing/contracts/wake-demand-data.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { rejectionOf, settle } from "./fixtures/fence-takeover.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  SearchStart,
  Searcher,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const SEEDS = 60;
const SWEEP = seconds(31);
const INPUT = { text: "apply", limit: 7 };

const test = testWith(JobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
  ],
});

beforeEach(resetSeen);

interface Tree {
  readonly executionId: string;
  readonly threadId: string;
  /** The answer of its approval; none for a root that is only queued. */
  readonly answer?: ReturnType<typeof answerOf>;
}

interface Cluster {
  readonly api: TestApp;
  readonly ingress: TestApp;
  readonly clock: VirtualClock;
}

type Operation = (cluster: Cluster, tree: Tree) => Promise<unknown>;

const keyOf = (tree: Tree) => ({ tenantId: "default", rootExecutionId: tree.executionId });
const leasesOf = ({ api }: Cluster) => api.resolve(ExecutionLeaseRepository);

/** What callers, operators and dying processes do to a tree while no worker is alive. */
const OPERATIONS: Readonly<Record<string, Operation>> = {
  answered: ({ ingress }, tree) =>
    tree.answer === undefined ? Promise.resolve() : ingress.enqueueResume(tree.answer),
  paused: ({ api }, tree) => api.pause(tree.threadId),
  unpaused: ({ api }, tree) => api.unpause(tree.threadId),
  "unpause died after its mark": (cluster, tree) => leasesOf(cluster).unpause(keyOf(tree)),
  cancelled: ({ api }, tree) => api.cancel(tree.threadId),
  "cancel died after its mark": (cluster, tree) => leasesOf(cluster).requestCancel(keyOf(tree)),
  held: (cluster, tree) =>
    leasesOf(cluster).raiseFrameworkHold(keyOf(tree), { reason: HoldReason.ModelSnapshotMismatch }),
  "stop died after its mark": (cluster, tree) =>
    leasesOf(cluster).requestStop(keyOf(tree), InterruptMode.AfterStep),
  "holder died": (cluster, tree) =>
    leasesOf(cluster).acquire("default", tree.executionId, seconds(30)),
  "a lease passed": ({ clock }) => clock.advance(SWEEP),
  "a deadline passed": ({ clock }) => clock.advance(hours(25)),
};

/** Every status a worker could change. */
async function statesOf(app: TestApp, trees: readonly Tree[]) {
  const records = app.resolve(ExecutionRecordRepository);
  const pauses = app.resolve(PausedExecutionRepository);
  const queue = app.resolve(RootExecutionQueueRepository);
  return Promise.all(
    trees.map(async ({ executionId }) => ({
      record: (await records.findByTenantIdAndRunId("default", executionId))?.status,
      pauses: (await pauses.findAllByTenantIdAndRootExecutionId("default", executionId)).map(
        (pause) => pause.status,
      ),
      row: (await queue.findByTenantIdAndExecutionId("default", executionId))?.status,
    })),
  );
}

/** The three by their roles: a role goes to the i-th instance built, so the first two are built here and the worker later. */
async function started(apps: readonly TestApp[]) {
  const [api, ingress, worker] = apps;
  if (api === undefined || ingress === undefined || worker === undefined)
    throw new Error("the test runs three instances");
  await api.ready();
  await ingress.ready();
  return { api, ingress, worker };
}

/** A few trees: `resting` wait for an approval, `queued` are roots nobody has begun. */
async function plantedTrees(
  { api, ingress }: Pick<Cluster, "api" | "ingress">,
  resting: number,
  queued: number,
): Promise<readonly Tree[]> {
  const trees: Tree[] = [];
  for (let index = 0; index < resting; index += 1) {
    const paused = await execute(api, SearchStart, INPUT);
    trees.push({ ...paused, answer: answerOf(paused, { approved: true }) });
  }
  for (let index = 0; index < queued; index += 1)
    trees.push(await ingress.enqueue(SearchStart, INPUT as never));
  return trees;
}

/** Whether the call was refused; one that waits for the lease of a holder that died gets the time for it to pass. */
async function carriedOut({ clock }: Cluster, call: Promise<unknown>): Promise<boolean> {
  const state: { isOver: boolean } = { isOver: false };
  const refused = rejectionOf(call).then((error) => {
    state.isOver = true;
    return error !== undefined;
  });
  await settle();
  if (!state.isOver) await clock.advance(SWEEP);
  return refused;
}

/** Up to four operations on random trees; one the tree's state refuses is part of the walk: it changes nothing. */
async function walked(
  cluster: Cluster,
  trees: readonly Tree[],
  below: (count: number) => number,
): Promise<string> {
  const story: string[] = [];
  const operations = Object.entries(OPERATIONS);
  for (let step = below(5); step > 0; step -= 1) {
    const [name, operation] = operations[below(operations.length)] ?? [];
    const at = below(trees.length);
    const tree = trees[at];
    if (operation === undefined || tree === undefined) continue;
    const isRefused = await carriedOut(cluster, operation(cluster, tree));
    story.push(`${String(at)}: ${String(name)}${isRefused ? " (refused)" : ""}`);
  }
  return story.join("; ");
}

/** The two properties: a demand of 0 leaves a real worker nothing to do, and its sweeps bring any demand to 0. */
async function provenAtZero(
  { ingress, clock }: Cluster,
  worker: TestApp,
  trees: readonly Tree[],
  story: string,
): Promise<void> {
  await clock.advance(SWEEP);
  const demand = await ingress.readClusterDemand();
  const before = await statesOf(ingress, trees);

  await worker.ready();
  expect(worker.role).toBe(ExecutionRole.Worker);
  for (let sweep = 0; sweep < 8; sweep += 1) await clock.advance(SWEEP);

  const after = await statesOf(ingress, trees);
  const told = `${story} — ${JSON.stringify(demand)} ${JSON.stringify(before)} → ${JSON.stringify(after)}`;
  if (demand.totalWakeDemand === 0) expect(after, `slept: ${told}`).toEqual(before);
  const left = await ingress.readClusterDemand();
  expect(left.totalWakeDemand, `loops: ${told} left ${JSON.stringify(left)}`).toBe(0);
}

describe("#786: a pool at zero, against a real worker", () => {
  for (let seed = 1; seed <= SEEDS; seed += 1)
    test(`seed ${String(seed)}: a demand of 0 leaves the worker nothing to do, and its sweeps bring any demand to 0`, async ({
      apps,
      clock,
      mockModel,
    }) => {
      const random = randomOf(seed);
      const below = (count: number): number => Math.floor(random() * count);
      const { api, ingress, worker } = await started(apps);
      const resting = below(3);
      const queued = resting === 0 ? 1 : below(2);
      mockModel(Searcher)
        .thenReturn(...Array.from({ length: resting }, () => callTool(Apply, { text: "job" })))
        .thenReturnAlways(replyWith(ShortlistDto, { text: "Applied." }));
      const trees = await plantedTrees({ api, ingress }, resting, queued);

      const story = await walked({ api, ingress, clock }, trees, below);
      await provenAtZero({ api, ingress, clock }, worker, trees, story);
    });

  // a tree at work that an operator or the framework stopped is rare in the random walks
  test.for([
    // the record says `running` until a worker writes that the tree rests
    { names: ["answered", "paused"], demand: 1 },
    // somebody is to be told of the hold; then it waits for an operator
    { names: ["answered", "held"], demand: 1 },
    { names: ["answered", "held", "holder died"], demand: 1 },
    // the caller's own process went on with it
    { names: ["answered", "paused", "unpaused"], demand: 0 },
    { names: ["answered", "paused", "unpause died after its mark"], demand: 1 },
    { names: ["answered", "paused", "cancel died after its mark"], demand: 1 },
    { names: ["paused", "stop died after its mark"], demand: 1 },
  ])("$names: a demand of $demand", async ({ names, demand }, { apps, clock, mockModel }) => {
    const { api, ingress, worker } = await started(apps);
    mockModel(Searcher)
      .thenReturn(callTool(Apply, { text: "job" }))
      .thenReturnAlways(replyWith(ShortlistDto, { text: "Applied." }));
    const cluster = { api, ingress, clock };
    const trees = await plantedTrees(cluster, 1, 0);
    const [tree] = trees;
    if (tree === undefined) throw new Error("one tree was planted");
    for (const name of names) await OPERATIONS[name]?.(cluster, tree);
    await clock.advance(SWEEP);

    expect((await ingress.readClusterDemand()).totalWakeDemand).toBe(demand);
    await provenAtZero(cluster, worker, trees, names.join("; "));
  });
});
