import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../../src/infrastructure/store-call-timeout.js";
import { replyWith, type TestApp, type WorkflowFixtures } from "../../../src/testing/index.js";
import { ms, seconds } from "../../../src/units/index.js";
import { resetSeen, Searcher, SearchStart, ShortlistDto } from "../fixtures/run-input.workflow.js";

/**
 * One trial of the random interleaving search of `app.enqueue` (#1609, PR review r3): two callers (one business key, or a single
 * caller without one), a cancel by thread, an owner's erasure, two workers and their sweeps, on instances that share their stores.
 * Every store call of the enqueue path is delayed by a random number of event-loop turns and may be refused, lose its answer or
 * land late; a worker's may stall. All of it is drawn from the seed.
 */

/** What a caller was answered. */
interface Accepted {
  readonly executionId: string;
  readonly status: string;
}

/** What happened in one trial: what the invariants are checked on, and `log`, the interleaving to read when one is broken. */
export interface Trial {
  readonly storage: string;
  readonly seed: number;
  readonly isKeyed: boolean;
  readonly isNamed: boolean;
  readonly hasCancel: boolean;
  readonly hasErasure: boolean;
  readonly roots: ReadonlySet<string>;
  readonly accepted: readonly Accepted[];
  readonly refusals: number;
  readonly cancelled: readonly boolean[];
  readonly isErased: boolean;
  /** Roots whose cancel mark could not be written: what runs of them is documented. */
  readonly unmarked: ReadonlySet<string>;
  /** When each root's row was looked for after two lost answers, landed late, was claimed first and was marked: positions in `log`. */
  readonly at: (what: "looked" | "landed" | "claimed" | "marked", executionId: string) => number;
  readonly log: readonly string[];
}

type AnyCall = (...args: unknown[]) => Promise<unknown>;

/** Mulberry32: the whole trial follows from its seed. */
function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

const lost = (operation: string) =>
  new StoreError.OutcomeUnknown({
    store: "SearchStore",
    operation,
    source: StoreOutcomeSource.Transport,
    cause: new Error("connection reset"),
  });

/** The root a store call is about. */
function rootOf([first, second]: readonly unknown[]): string {
  if (typeof first === "object" && first !== null)
    for (const key of ["runId", "executionId", "rootExecutionId"]) {
      const id: unknown = Reflect.get(first, key);
      if (typeof id === "string") return id;
    }
  return String(second ?? first);
}

/** The writes of a caller that may fail. */
const FAULTY = ["enqueue", "createThread", "appendIfRunAbsent", "requestCancel"];
const RECORD_CALLS = [
  "createThread",
  "appendIfRunAbsent",
  "findByTenantIdAndRunId",
  "completeIfStatus",
];

/** Runs the trial of `seed` to rest: every caller answered, every late write landed, the workers with nothing left to do. */
export async function trialOf(
  storage: string,
  seed: number,
  { apps, clock, mockModel }: Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">,
): Promise<Trial> {
  resetSeen();
  const random = randomOf(seed);
  const chance = (share: number): boolean => random() < share;
  const pick = (count: number): number => Math.floor(random() * count);
  mockModel(Searcher).thenReturnAlways(replyWith(ShortlistDto, { text: "r" }));
  const [ingress, api, first, second] = apps;
  if (!ingress || !api || !first || !second) throw new Error("a trial runs four instances");
  await ingress.ready();
  await api.ready();
  const queue = ingress.resolve(RootExecutionQueueRepository);
  const rest = queue.countByStatus.bind(queue);

  const log: string[] = [];
  const times = new Map<string, number>();
  const note = (what: string, id: string): void => {
    if (!times.has(`${what} ${id}`)) times.set(`${what} ${id}`, log.length);
  };
  const roots = new Set<string>();
  const unmarked = new Set<string>();
  const late: Promise<unknown>[] = [];
  const failRate = chance(0.75) ? 0.18 : 0;
  let stalls = chance(0.4) ? 1 + pick(2) : 0;
  // the instances of one in-memory application share a store object: who calls is known by the async context
  const caller = new AsyncLocalStorage<string>();
  const wrapped = new Map<object, Set<string>>();

  const delayed = async (who: string, isWorker: boolean, op: string, id: string) => {
    if (isWorker && op !== "findByTenantIdAndRunId" && stalls > 0 && chance(0.3)) {
      stalls -= 1;
      log.push(`${who}.${op}(${id}) stalls`);
      await turns(150 + pick(300));
    } else await turns(pick(6));
  };
  /** One fault of a caller's write: refused, done with its answer lost, or landing after its caller gave it up. */
  const faulted = async (who: string, op: string, id: string, call: () => Promise<unknown>) => {
    const kind = pick(3);
    log.push(`${who}.${op}(${id}) ${String(["refused", "loses its answer", "lands late"][kind])}`);
    if (op === "requestCancel") unmarked.add(id);
    if (kind === 0) throw new Error("refused");
    if (kind === 1) {
      await call().catch(() => undefined);
      await turns(pick(60));
      throw lost(op);
    }
    const landing = turns(10 + pick(60)).then(async () => {
      if (op === "enqueue") note("landed", id);
      log.push(`${who}.${op}(${id}) lands`);
      await call().catch(() => undefined);
    });
    late.push(landing);
    throw lost(op);
  };
  const wrap = (owner: string, store: object, op: string): void => {
    const done = wrapped.get(store) ?? new Set<string>();
    wrapped.set(store, done);
    if (done.has(op)) return;
    done.add(op);
    const real = (Reflect.get(store, op) as AnyCall).bind(store);
    vi.spyOn(store as Record<string, AnyCall>, op).mockImplementation(async (...args) => {
      const actor = caller.getStore();
      const who = actor ?? owner;
      const id = rootOf(args);
      if (op === "enqueue") roots.add(id);
      await delayed(who, actor === undefined, op, id);
      const isFaulty = (actor === "A" || actor === "B") && FAULTY.includes(op);
      if (isFaulty && (op !== "requestCancel" || canMarkFail) && chance(failRate))
        return faulted(who, op, id, () => real(...args));
      const answer = await real(...args);
      const about = answer as { executionId?: string; kind?: string } | boolean | undefined;
      if (op === "claimNextQueued") {
        if (typeof about === "object") note("claimed", String(about.executionId));
        if (typeof about === "object") log.push(`${who} claims ${String(about.executionId)}`);
      } else {
        const said = typeof about === "object" ? about.kind : about;
        log.push(
          `${who}.${op}(${id}) ${typeof said === "string" || said === false ? String(said) : ""}`,
        );
      }
      if (op === "requestCancel") note("marked", id);
      await turns(pick(4));
      return answer;
    });
  };
  const canMarkFail = chance(0.15);
  const wrapCalls = (who: string, app: TestApp, ops: readonly string[]): void => {
    for (const op of ops) wrap(who, app.resolve(RootExecutionQueueRepository), op);
    for (const op of RECORD_CALLS) wrap(who, app.resolve(ExecutionRecordRepository), op);
  };
  for (const [who, app] of [
    ["A", ingress],
    ["B", api],
  ] as const) {
    wrapCalls(who, app, ["enqueue", "claimNextQueued"]);
    wrap(who, app.resolve(ExecutionLeaseRepository), "requestCancel");
  }
  // the look after two lost answers: noted, never delayed by a draw of its own
  const look = queue.findByTenantIdAndExecutionId.bind(queue);
  vi.spyOn(queue, "findByTenantIdAndExecutionId").mockImplementation(async (tenantId, id) => {
    const row = await look(tenantId, id);
    if (caller.getStore() !== undefined) note("looked", id);
    return row;
  });

  const isKeyed = chance(0.55);
  const isNamed = chance(0.5);
  const hasCancel = chance(0.3) && isNamed;
  const hasErasure = chance(0.3);
  const options = {
    ownerId: "gone",
    ...(isNamed ? { threadId: "t-n" } : {}),
    ...(isKeyed ? { idempotencyKey: "k:1" } : {}),
  };
  const accepted: Accepted[] = [];
  let refusals = 0;
  const enqueues = async (who: string, app: TestApp, delay: number): Promise<void> => {
    await turns(delay);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const root = await app.enqueue(SearchStart, { text: "x", limit: 3 } as never, options);
        accepted.push(root);
        log.push(`${who} accepted ${root.executionId} ${root.status}`);
        return;
      } catch (error) {
        refusals += 1;
        const name = error instanceof Error ? error.constructor.name : String(error);
        log.push(`${who} refused ${name}: ${String(error).slice(0, 80)}`);
        if (/Eras/.test(name)) return;
        await turns(pick(10));
      }
    }
  };
  const cancelled: boolean[] = [];
  let isErased = false;
  const actors: Promise<unknown>[] = [caller.run("A", () => enqueues("A", ingress, pick(10)))];
  if (isKeyed) actors.push(caller.run("B", () => enqueues("B", api, pick(40))));
  if (hasCancel)
    actors.push(
      caller
        .run("C", () => turns(pick(60)))
        .then(async () => {
          // a cancel that rejects promised nothing (a stalled store): asked again, it ends what the first one left half done
          for (let attempt = 0; attempt < 4 && cancelled.length === 0; attempt += 1) {
            const answer = await api.cancel("t-n", { ownerId: "gone" }).catch(String);
            log.push(`cancel ${JSON.stringify(answer)}`);
            if (typeof answer === "object") cancelled.push(answer.cancelled);
            else if (answer.includes("UnknownThread")) return;
          }
        }),
    );
  if (hasErasure)
    actors.push(
      turns(pick(80)).then(async () => {
        log.push("erasure starts");
        const drain = { undoDrainTimeout: ms(0), abandonUndo: true } as const;
        // a stalled store refuses the erasure: its caller asks again, as an operator would
        const report = await api.eraseData({ ownerId: "gone" }, drain).catch(String);
        const said = typeof report === "string" ? report : report.status;
        isErased = said === "completed";
        log.push(`erasure ${said}`);
      }),
    );
  actors.push(
    turns(pick(40)).then(async () => {
      for (const [who, app] of [
        ["W1", first],
        ["W2", second],
      ] as const) {
        await app.ready();
        wrapCalls(who, app, ["claimNextQueued"]);
      }
    }),
  );

  const main = { isDone: false };
  const acting = Promise.all(actors).then(() => {
    main.isDone = true;
  });
  // time passes for the sweeps in small steps, so no call is cut at its 15 s bound by the clock alone
  for (let step = 0; (step < 14 || !main.isDone) && step < 400; step += 1) {
    await turns(30);
    await clock.advance(seconds(4));
  }
  await acting;
  await Promise.all(late);
  await turns(300);
  for (let step = 0; step < 40; step += 1) {
    await clock.advance(seconds(8));
    await turns(12);
    const counts = await rest();
    if (step > 9 && counts.queued + counts.running === 0) break;
  }
  await turns(60);
  const at: Trial["at"] = (what, id) => times.get(`${what} ${id}`) ?? Number.POSITIVE_INFINITY;
  const drawn = { storage, seed, isKeyed, isNamed, hasCancel, hasErasure, roots };
  return { ...drawn, accepted, refusals, cancelled, isErased, unmarked, at, log };
}
