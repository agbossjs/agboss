/** What the tests of a queued child of a paused, stopped or cancelled tree share: the stores, the request, the waiting. */
import { vi } from "vitest";
import { InterruptMode } from "../../../src/app/interrupt-types.js";
import type { Class } from "../../../src/components/injection.js";
import { ExecutionRecordRepository, SqliteExecutionLeaseRepository } from "../../../src/index.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import type { VirtualClock } from "../../../src/testing/clock.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { seconds } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { settle } from "./fence-takeover.js";
import {
  queued,
  QueuedChildApplication,
  QueuedChildSqliteApplication,
} from "./queued-child.workflow.js";

export const THREAD = "t-queued-child";

/** The built-in stores: the application on them, and the classes a test puts itself before. */
export const STORES = [
  {
    store: "in-memory",
    application: QueuedChildApplication,
    queue: InMemoryChildExecutionQueueRepository.prototype,
    leases: InMemoryExecutionLeaseRepository.prototype,
  },
  {
    store: "SQLite",
    application: QueuedChildSqliteApplication,
    queue: SqliteChildExecutionQueueRepository.prototype,
    leases: SqliteExecutionLeaseRepository.prototype,
  },
] as const;
export type Store = (typeof STORES)[number];

/** The store's own method, for a test that puts itself before it: called with the store it is asked of. */
export const ownOf = <TStore extends object, TName extends keyof TStore>(
  store: TStore,
  name: TName,
): TStore[TName] => store[name];

/** What an operator asks of the tree, and how the call ends for it. */
export interface Asked {
  readonly kind: "pause" | "stop" | "cancel";
  readonly mode?: InterruptMode;
}
export const PAUSES: readonly Asked[] = [
  { kind: "pause", mode: InterruptMode.AfterStep },
  { kind: "pause", mode: InterruptMode.Immediate },
];
export const ENDS: readonly Asked[] = [
  { kind: "stop", mode: InterruptMode.AfterStep },
  { kind: "stop", mode: InterruptMode.Immediate },
  { kind: "cancel" },
];
export const nameOf = ({ kind, mode }: Asked): string =>
  mode === undefined ? kind : `${kind} ${mode}`;

export function ask(app: TestApp, { kind, mode }: Asked): Promise<unknown> {
  if (kind === "cancel") return app.cancel(THREAD);
  const options = mode === undefined ? {} : { mode };
  return kind === "pause" ? app.pause(THREAD, options) : app.stop(THREAD, options);
}

/** Both instances, the second ready first: its worker claims what the first queues. */
export async function bothReady(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await second.ready();
  await first.ready();
  return [first, second];
}

/** A call as the test follows it: what it settled with, once it did. */
export interface Followed {
  readonly status: () => string;
}
export function followed(call: Promise<unknown>): Followed {
  const seen = { status: "pending" };
  call.then(
    (output) => {
      seen.status = String((output as { readonly status?: unknown }).status);
    },
    (error: unknown) => {
      seen.status = `threw ${(error as Error).name}: ${(error as Error).message}`;
    },
  );
  return { status: () => seen.status };
}
export const started = (app: TestApp, start: Class): Followed =>
  followed(execute(app, start, { note: "order" }, { threadId: THREAD }));

/** `count` times `by` seconds of the clock, everything that follows from each done. */
export async function pass(clock: VirtualClock, count: number, by = 10): Promise<void> {
  for (let step = 0; step < count; step += 1) {
    await clock.advance(seconds(by));
    await settle();
  }
}

/** The clock moved on, a second at a time, until `isMet` or `limit` seconds; how many it took. */
export async function passUntil(
  clock: VirtualClock,
  isMet: () => boolean,
  limit = 300,
): Promise<number> {
  await settle();
  for (let second = 0; second < limit; second += 1) {
    if (isMet()) return second;
    await pass(clock, 1, 1);
  }
  throw new Error(`not met in ${String(limit)} s of the clock; ran ${queued.ran.join()}`);
}

/** A queue that gives nothing while closed, and counts what is saved and claimed. */
interface ClaimGate {
  isOpen: boolean;
  saved: number;
  claims: number;
}

/** The claims of the queue: none while closed, counted, and capped so that a loop without a wait ends. */
export function claimsOf({ queue }: Store, isOpen: boolean): ClaimGate {
  const gate: ClaimGate = { isOpen, saved: 0, claims: 0 };
  const claim = ownOf(queue, "claimFirstByStatusQueuedOrderByDepthDesc");
  const save = ownOf(queue, "saveIfAbsent");
  vi.spyOn(queue, "saveIfAbsent").mockImplementation(async function (this: typeof queue, ...args) {
    const isSaved = await save.apply(this as never, args);
    gate.saved += 1;
    return isSaved;
  });
  vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockImplementation(async function (
    this: typeof queue,
    ...args
  ) {
    if (!gate.isOpen || gate.claims >= 60) return undefined;
    const row = await claim.apply(this as never, args);
    if (row !== undefined) gate.claims += 1;
    return row;
  });
  return gate;
}

/** The reads of a tree's marks fail while `isDown`. */
export function marksOf({ leases }: Store): { isDown: boolean; failed: number } {
  const marks = { isDown: false, failed: 0 };
  const markedOf = ownOf(leases, "markedOf");
  vi.spyOn(leases, "markedOf").mockImplementation(function (this: typeof leases, ...args) {
    if (!marks.isDown) return markedOf.apply(this as never, args);
    marks.failed += 1;
    return Promise.reject(new Error("the store does not answer"));
  });
  return marks;
}

/** How often each of `names` ran. */
export const countOf = (name: string): number => queued.ran.filter((each) => each === name).length;

export async function recordOf(app: TestApp): Promise<string | undefined> {
  const [record] = await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
  return record?.status;
}

/** A step waits at `opened` until the test opens it. */
export function gateOf(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}
