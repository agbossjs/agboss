/**
 * #1890: the contract's watch cases refuse a root queue that queues a parked root again and wakes nobody, or wakes before it wrote,
 * and take the built-in store. The cases run in this process: a case whose wake-up never comes is one that did not end.
 */
import { storeClockOf } from "../../helpers/store-clock.js";
import { describe, expect, it } from "vitest";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { instanceContextOf } from "../../../src/testing/contracts/instance-context.js";
import { ROOT_QUEUE_WATCH_CASES } from "../../../src/testing/contracts/root-execution-queue-watch.cases.js";

type Unpark = InMemoryRootExecutionQueueRepository["unparkByTenantIdAndExecutionId"];
/** The unpark of a wrong store, over the built-in one and the open watches of its database. */
type Breaking = (unpark: Unpark, watchers: Set<() => void>) => Unpark;

const UNPARKED = "a parked root queued again wakes the watch; it is claimed on the wake-up (#1890)";

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((next) => setImmediate(next));
}

/** The built-in unpark with the watches out of its reach: nobody is woken. */
const wakesNobody: Breaking =
  (unpark, watchers) =>
  async (...root) => {
    const open = [...watchers];
    watchers.clear();
    const isQueued = await unpark(...root);
    for (const wake of open) watchers.add(wake);
    return isQueued;
  };

/** Wakes, and writes only after the woken worker has looked. */
const wakesTooEarly: Breaking =
  (unpark, watchers) =>
  async (...root) => {
    for (const wake of [...watchers]) wake();
    await turns(5);
    return wakesNobody(unpark, watchers)(...root);
  };

/** The names of the cases that fail, or have not ended after every turn the store needs. */
async function refusedOf(breaking?: Breaking): Promise<string[]> {
  const passed = new Set<string>();
  for (const { name, run } of ROOT_QUEUE_WATCH_CASES) {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const queueOf = (instanceId: string): InMemoryRootExecutionQueueRepository => {
      const { application } = instanceContextOf(clock, instanceId);
      const queue = new InMemoryRootExecutionQueueRepository(
        storeClockOf(clock),
        application,
        database,
      );
      if (breaking !== undefined)
        queue.unparkByTenantIdAndExecutionId = breaking(
          queue.unparkByTenantIdAndExecutionId.bind(queue),
          database.rootQueueWatchers,
        );
      return queue;
    };
    const ended = run({
      clock,
      first: queueOf("instance-1"),
      second: queueOf("instance-2"),
    }).then(
      () => passed.add(name),
      () => undefined,
    );
    await Promise.race([ended, turns(50)]);
  }
  return ROOT_QUEUE_WATCH_CASES.map(({ name }) => name).filter((name) => !passed.has(name));
}

describe("the watch cases of the root queue and an unpark (#1890)", () => {
  it("take the built-in store", async () => {
    expect(await refusedOf()).toEqual([]);
  });

  it.each([
    ["wakes nobody", wakesNobody],
    ["wakes before it writes", wakesTooEarly],
  ])("refuse a store whose unpark %s", async (_what, breaking) => {
    expect(await refusedOf(breaking)).toEqual([UNPARKED]);
  });
});
