// #1890 beside #1616: the published cases refuse a queue that parks a claimed root and is wrong with what its tenant was charged, or
// with the place it had.
import { describe, expect, it } from "vitest";
import type { StoreClock } from "../../src/infrastructure/clock.js";
import type { ApplicationContext } from "../../src/flow/context/application-context.js";
import { treeKeyOf, type InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { givenBackIn } from "../../src/infrastructure/in-memory-queue-levels.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { refusedBy } from "./fixtures/refused-by.js";

/** A queue whose park of a claim does something more to the store, beside what the right one does. */
abstract class WrongParkRoots extends InMemoryRootExecutionQueueRepository {
  readonly #stored: InMemoryDatabase;

  constructor(
    clock: Pick<StoreClock, "now">,
    application: ApplicationContext,
    database: InMemoryDatabase,
  ) {
    super(clock, application, database);
    this.#stored = database;
  }

  protected abstract after(database: InMemoryDatabase, claimed: QueuedRootExecution): void;

  override async parkByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    claimedAt?: Date,
  ): Promise<boolean> {
    const claimed = this.#stored.rootQueue.get(treeKeyOf(tenantId, executionId));
    const isParked = await super.parkByTenantIdAndExecutionId(tenantId, executionId, claimedAt);
    if (isParked && claimed !== undefined) this.after(this.#stored, claimed);
    return isParked;
  }
}

class KeptChargeRoots extends WrongParkRoots {
  protected after(database: InMemoryDatabase, claimed: QueuedRootExecution): void {
    const taken = claimed.fairCharge === undefined ? undefined : -claimed.fairCharge;
    givenBackIn(database, "root", { ...claimed, fairCharge: taken });
  }
}

class TwiceGivenBackRoots extends WrongParkRoots {
  protected after(database: InMemoryDatabase, claimed: QueuedRootExecution): void {
    givenBackIn(database, "root", claimed);
  }
}

/** Says of a parked root that it ended, as a root that rests at a pause did: its lease then counts. */
class EndedParkRoots extends WrongParkRoots {
  protected after(
    database: InMemoryDatabase,
    { tenantId, executionId }: QueuedRootExecution,
  ): void {
    const key = treeKeyOf(tenantId, executionId);
    const parked = database.rootQueue.get(key);
    if (parked !== undefined) database.rootQueue.set(key, { ...parked, endedAt: new Date(0) });
  }
}

const ONCE = "a claimed root that is parked gives its tenant the charge back exactly once";
const AGAIN = `${ONCE}: queued again and parked as a queued one after it (#1890)`;
const CANCELLED = `${ONCE}: cancelled while it is parked (#1890)`;

describe("#1890: the contracts refuse a queue that parks a claimed root wrongly", () => {
  it.each([
    ["keeps what the claim cost", KeptChargeRoots],
    ["gives it back twice", TwiceGivenBackRoots],
  ])("one that %s", async (_how, Roots) => {
    expect(await refusedBy(Roots)).toEqual({
      queue: [AGAIN, CANCELLED],
      children: [],
      shared: [],
    });
  });

  it("one whose parked root holds a place under the cap as long as its tree's lease lives", async () => {
    const { shared } = await refusedBy(EndedParkRoots);
    expect(shared).toEqual([
      "a parked root takes no place though its tree's lease lives: it did not begin (#1890)",
    ]);
  });
});
