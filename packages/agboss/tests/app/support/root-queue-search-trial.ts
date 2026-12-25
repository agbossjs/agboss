import { vi } from "vitest";
import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, type TestApp, type WorkflowFixtures } from "../../../src/testing/index.js";
import { ms, seconds } from "../../../src/units/index.js";
import { resetSeen, Searcher, SearchStart, ShortlistDto } from "../fixtures/run-input.workflow.js";
import { drawsOf, SearchStores, turns, type Draws } from "./root-queue-search-stores.js";

/**
 * One trial of the random interleaving search of `app.enqueue` (#1609, PR review r3): two callers (one business key, or a single
 * caller without one), a cancel by thread, an owner's erasure, two workers and their sweeps, on instances that share their stores
 * (`SearchStores`). All of it is drawn from the seed.
 */

/** What a caller was answered. */
interface Accepted {
  readonly executionId: string;
  readonly status: string;
}

/** What a trial does beside the enqueues. */
interface Plan {
  readonly isKeyed: boolean;
  readonly isNamed: boolean;
  readonly hasCancel: boolean;
  readonly hasErasure: boolean;
}

/** What happened in one trial: what the invariants are checked on. */
export interface Trial extends Plan {
  readonly stores: SearchStores;
  readonly accepted: readonly Accepted[];
  /** What the cancel that was answered said. */
  readonly cancelled: readonly boolean[];
}

const RECORD_CALLS = [
  "createThread",
  "appendIfRunAbsent",
  "findByTenantIdAndRunId",
  "completeIfStatus",
  "completeUnderLease",
];

function planOf({ chance }: Draws): Plan {
  const isKeyed = chance(0.55);
  const isNamed = chance(0.5);
  const hasCancel = chance(0.3) && isNamed;
  return { isKeyed, isNamed, hasCancel, hasErasure: chance(0.3) };
}

const wrapCalls = (stores: SearchStores, who: string, app: TestApp, ops: readonly string[]) => {
  stores.wrap(who, app.resolve(RootExecutionQueueRepository), ops);
  stores.wrap(who, app.resolve(ExecutionRecordRepository), RECORD_CALLS);
};

/** The stores of the two callers' instances, and the look after two lost answers: noted, never delayed by a draw of its own. */
function wrapCallers(stores: SearchStores, ingress: TestApp, api: TestApp): void {
  for (const [who, app] of [
    ["A", ingress],
    ["B", api],
  ] as const) {
    wrapCalls(stores, who, app, ["enqueue", "claimNextQueued"]);
    stores.wrap(who, app.resolve(ExecutionLeaseRepository), ["requestCancel"]);
  }
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const look = queue.findByTenantIdAndExecutionId.bind(queue);
  vi.spyOn(queue, "findByTenantIdAndExecutionId").mockImplementation(async (tenantId, id) => {
    const row = await look(tenantId, id);
    if (stores.caller.getStore() !== undefined) stores.note("looked", id);
    return row;
  });
}

/** Who acts in a trial: each a promise that ends when it is done. */
class Actors {
  readonly accepted: Accepted[] = [];
  readonly cancelled: boolean[] = [];

  constructor(
    private readonly stores: SearchStores,
    private readonly draws: Draws,
    private readonly plan: Plan,
  ) {}

  /** A caller that asks up to four times, as one that was refused does. */
  enqueues(who: string, app: TestApp, delay: number): Promise<void> {
    const { isNamed, isKeyed } = this.plan;
    const options = {
      ownerId: "gone",
      ...(isNamed ? { threadId: "t-n" } : {}),
      ...(isKeyed ? { idempotencyKey: "k:1" } : {}),
    };
    return this.stores.caller.run(who, async () => {
      await turns(delay);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const root = await app.enqueue(SearchStart, { text: "x", limit: 3 } as never, options);
          this.accepted.push(root);
          this.stores.log.push(`${who} accepted ${root.executionId} ${root.status}`);
          return;
        } catch (error) {
          const name = error instanceof Error ? error.constructor.name : String(error);
          this.stores.log.push(`${who} refused ${name}: ${String(error).slice(0, 80)}`);
          if (name.includes("Eras")) return;
          await turns(this.draws.pick(10));
        }
      }
    });
  }

  /** A cancel that rejects promised nothing (a stalled store): asked again, it ends what the first one left half done. */
  async cancels(app: TestApp, delay: number): Promise<void> {
    await turns(delay);
    for (let attempt = 0; attempt < 4 && this.cancelled.length === 0; attempt += 1) {
      const answer = await app.cancel("t-n", { ownerId: "gone" }).catch(String);
      this.stores.log.push(`cancel ${JSON.stringify(answer)}`);
      if (typeof answer === "object") this.cancelled.push(answer.cancelled);
      else if (answer.includes("UnknownThread")) return;
    }
  }

  async erases(app: TestApp, delay: number): Promise<void> {
    await turns(delay);
    this.stores.log.push("erasure starts");
    const drain = { undoDrainTimeout: ms(0), abandonUndo: true } as const;
    // a stalled store refuses the erasure; the job it opened is finished by a sweep
    const report = await app.eraseData({ ownerId: "gone" }, drain).catch(String);
    this.stores.log.push(`erasure ${typeof report === "string" ? report : report.status}`);
  }

  async work(workers: readonly TestApp[], delay: number): Promise<void> {
    await turns(delay);
    for (const [at, app] of workers.entries()) {
      await app.ready();
      wrapCalls(this.stores, `W${String(at + 1)}`, app, ["claimNextQueued"]);
    }
  }
}

/** Time passes for the sweeps, in small steps — no call is cut at its 15 s bound by the clock alone — until everybody is done. */
async function untilDone(clock: WorkflowFixtures["clock"], acting: Promise<unknown>) {
  const main = { isDone: false };
  const done = acting.then(() => {
    main.isDone = true;
  });
  for (let step = 0; (step < 14 || !main.isDone) && step < 400; step += 1) {
    await turns(30);
    await clock.advance(seconds(4));
  }
  await done;
}

/** The workers go on until no root waits or runs. */
async function untilAtRest(
  clock: WorkflowFixtures["clock"],
  open: () => Promise<{ readonly queued: number; readonly running: number }>,
) {
  await turns(300);
  for (let step = 0; step < 40; step += 1) {
    await clock.advance(seconds(8));
    await turns(12);
    const counts = await open();
    if (step > 9 && counts.queued + counts.running === 0) break;
  }
  await turns(60);
}

/** Runs the trial of `seed` to rest: every caller answered, every late write landed, the workers with nothing left to do. */
export async function trialOf(
  seed: number,
  { apps, clock, mockModel }: Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">,
): Promise<Trial> {
  resetSeen();
  mockModel(Searcher).thenReturnAlways(replyWith(ShortlistDto, { text: "r" }));
  const [ingress, api, ...workers] = apps;
  if (ingress === undefined || api === undefined) throw new Error("a trial runs four instances");
  await ingress.ready();
  await api.ready();
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const draws = drawsOf(seed);
  const stores = new SearchStores(draws);
  wrapCallers(stores, ingress, api);
  const plan = planOf(draws);
  const actors = new Actors(stores, draws, plan);
  const acting = [actors.enqueues("A", ingress, draws.pick(10))];
  if (plan.isKeyed) acting.push(actors.enqueues("B", api, draws.pick(40)));
  if (plan.hasCancel) acting.push(actors.cancels(api, draws.pick(60)));
  if (plan.hasErasure) acting.push(actors.erases(api, draws.pick(80)));
  acting.push(actors.work(workers, draws.pick(40)));

  await untilDone(clock, Promise.all(acting));
  await stores.landed();
  await untilAtRest(clock, () => queue.countByStatus());
  return { ...plan, stores, accepted: actors.accepted, cancelled: actors.cancelled };
}
