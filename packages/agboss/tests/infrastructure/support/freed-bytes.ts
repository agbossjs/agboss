import { copyFileSync, readFileSync } from "node:fs";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { instanceContextOf } from "../../../src/testing/contracts/instance-context.js";
import { queuedRoot } from "../../../src/testing/contracts/queued-root.js";
import type { Bytes } from "../../../src/units/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { temporarySqlitePath } from "../contracts/store-kinds.js";

/**
 * A SQLite file whose pages split and merge while the roots of two owners are queued and ended (#1471 AC7): what an erasure of one
 * of them can leave in the unused part of a page. The rows of a seed are the same in every file, so is their place.
 */

/** What every payload of ann's roots holds, and nothing else does. */
export const SECRET = "secret~ann~";

export interface Stores {
  readonly path: string;
  readonly connection: SqliteConnection;
  readonly queue: SqliteRootExecutionQueueRepository;
  readonly leases: SqliteExecutionLeaseRepository;
}

/** The stores of one instance on `path`; `maxErasureRewrite` as the application's driver says it. */
export function storesOn(path: string, maxErasureRewrite?: Bytes): Stores {
  const clock = new VirtualClock();
  const instance = instanceContextOf(clock, "instance-1");
  const settings = {
    kind: "sqlite",
    path,
    ...(maxErasureRewrite === undefined ? {} : { maxErasureRewrite }),
  };
  const connection = new SqliteConnection(settings, instance.storeClock);
  const queue = new SqliteRootExecutionQueueRepository(
    connection,
    storeClockOf(clock),
    instance.application,
  );
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    instance.storeClock,
    instance.application,
  );
  return { path, connection, queue, leases };
}

/** The numbers of a seed. */
function drawsOf(seed: number): () => number {
  let state = Math.imul(seed, 0x9e3779b1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Queues the seed's roots of ann and bob: texts of many lengths, some of bob's roots gone in between. */
export async function filled({ connection, queue }: Stores, seed: number): Promise<void> {
  const draw = drawsOf(seed);
  for (let at = 0; at < 60; at += 1) {
    const ownerId = draw() < 0.4 ? "ann" : "bob";
    const executionId = `root-${String(Math.floor(draw() * 1e9))}`;
    const filler = "x".repeat(Math.floor(draw() * 1500));
    const payload = `${ownerId === "ann" ? SECRET : "other"}${filler}`;
    await queue.enqueue(queuedRoot(executionId, { ownerId, threadId: executionId, payload }));
    if (ownerId === "ann" || draw() < 0.6) continue;
    connection.database
      .prepare("DELETE FROM root_execution_queue WHERE execution_id = ?")
      .run(executionId);
  }
}

/** An owner's erasure in the queue, without what comes after it. */
export const ownerErased = (
  { queue }: Stores,
  ownerId: "ann" | "bob",
): ReturnType<Stores["queue"]["eraseData"]> =>
  queue.eraseData({
    scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId },
    keys: () => Promise.resolve({ roots: [], threads: [] }),
  });

export const annErased = (stores: Stores): ReturnType<typeof ownerErased> =>
  ownerErased(stores, "ann");

export const isInMainFile = (path: string): boolean => readFileSync(path).includes(SECRET);

/** The most seeds tried until one leaves a copy: far more than it takes. */
const MOST_SEEDS = 400;

/**
 * A seed that leaves a copy of an erased text in the main file when nothing rewrites it: looked for, since where rows lie depends on
 * the schema and on SQLite. None at all would make every test of the rewrite prove nothing, so that is an error.
 */
export async function seedWithCopy(): Promise<number> {
  for (let seed = 1; seed <= MOST_SEEDS; seed += 1) {
    const stores = storesOn(temporarySqlitePath(), 0 as Bytes);
    await filled(stores, seed);
    await annErased(stores);
    await stores.queue.scrubStorage();
    const isLeft = isInMainFile(stores.path);
    stores.connection.onDestroy();
    if (isLeft) return seed;
  }
  throw new Error("no seed leaves a copy: the rows no longer make SQLite move one");
}

/** The debts of the file. */
export const debtsOf = ({ connection }: Stores): unknown =>
  connection.database.prepare("SELECT owed, done FROM agboss_file_rewrites").get();

/** The file as a process that is killed now leaves it on the disk. */
export function imageOf(path: string): string {
  const image = temporarySqlitePath();
  for (const part of ["", "-wal"]) copyFileSync(`${path}${part}`, `${image}${part}`);
  return image;
}
