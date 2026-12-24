/**
 * #1609, review of the follow-up: a root queue that runs an ended root again, that gives back the wrong business key or that
 * answers a row it does not hold fails the queue contract's key cases.
 */
import { describe, expect, it } from "vitest";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { QueuedRootExecution } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { instanceContextOf } from "../../../src/testing/contracts/instance-context.js";
import { rootQueueKeyCases } from "../../../src/testing/contracts/root-execution-queue-key.cases.js";

type Queue = InMemoryRootExecutionQueueRepository;
/** Breaks a queue on `rows`, the rows of its database. */
type Breaking = (queue: Queue, rows: InMemoryDatabase["rootQueue"]) => void;

const isOver = (row: QueuedRootExecution | undefined): boolean =>
  row !== undefined &&
  row.erased !== true &&
  row.status !== ExecutionRecordStatus.Queued &&
  row.status !== ExecutionRecordStatus.Running;

const requeuesEnded: Breaking = (queue, rows) => {
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = (root) => {
    const key = treeKeyOf(root.tenantId, root.executionId);
    if (isOver(rows.get(key))) rows.delete(key);
    return enqueue(root);
  };
};

const failsOnEnded: Breaking = (queue, rows) => {
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = (root) =>
    isOver(rows.get(treeKeyOf(root.tenantId, root.executionId)))
      ? Promise.reject(new Error("duplicate key"))
      : enqueue(root);
};

const answersTheGivenRow: Breaking = (queue) => {
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = async (root) => {
    const outcome = await enqueue(root);
    return outcome.kind === "replayed" && outcome.row.executionId === root.executionId
      ? { kind: "replayed", row: { ...root, status: outcome.row.status } }
      : outcome;
  };
};

/** The save that lost its insert looks for the row that beat it once the withdrawal has removed it. */
const callsAWithdrawnRowErased: Breaking = (queue, rows) => {
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = async (root) => {
    const outcome = await enqueue(root);
    const isThere = rows.has(treeKeyOf(root.tenantId, root.executionId));
    return outcome.kind === "replayed" && !isThere ? { kind: "erased" } : outcome;
  };
};

const releasesEveryTenants: Breaking = (queue, rows) => {
  const releaseKey = queue.releaseKey.bind(queue);
  queue.releaseKey = async (_tenantId, executionId) => {
    for (const row of [...rows.values()])
      if (row.executionId === executionId) await releaseKey(row.tenantId, executionId);
  };
};

const releasesQueuedOnly: Breaking = (queue, rows) => {
  const releaseKey = queue.releaseKey.bind(queue);
  queue.releaseKey = async (tenantId, executionId) => {
    if (rows.get(treeKeyOf(tenantId, executionId))?.status === ExecutionRecordStatus.Queued)
      await releaseKey(tenantId, executionId);
  };
};

const releaseDropsThePayload: Breaking = (queue, rows) => {
  const releaseKey = queue.releaseKey.bind(queue);
  queue.releaseKey = async (tenantId, executionId) => {
    await releaseKey(tenantId, executionId);
    const key = treeKeyOf(tenantId, executionId);
    const row = rows.get(key);
    if (row !== undefined) rows.set(key, { ...row, payload: null });
  };
};

/** The names of the key cases a queue broken by `breaking` fails. */
async function failedBy(breaking: Breaking): Promise<readonly string[]> {
  const failed: string[] = [];
  for (const one of rootQueueKeyCases()) {
    const clock = new VirtualClock();
    const storeClock = new StoreClock(StoreTimeSource.Test, clock);
    const database = new InMemoryDatabase();
    const queueOf = (instanceId: string): Queue => {
      const { application } = instanceContextOf(clock, instanceId);
      const queue = new InMemoryRootExecutionQueueRepository(storeClock, application, database);
      breaking(queue, database.rootQueue);
      return queue;
    };
    await one
      .run({ clock, first: queueOf("instance-1"), second: queueOf("instance-2") })
      .catch(() => failed.push(one.name));
  }
  return failed;
}

describe("#1609: the queue contract holds a store to the row and the key of each root", () => {
  it("the store of the core passes every key case", async () => {
    expect(await failedBy(() => undefined)).toEqual([]);
  });

  it.each<readonly [string, Breaking, string, number]>([
    ["queues an ended root again", requeuesEnded, "that ended, saved again", 2],
    ["fails on an ended root", failsOnEnded, "that ended, saved again", 2],
    ["answers the row it was given", answersTheGivenRow, "the row the store holds", 2],
    ["calls a withdrawn row erased", callsAWithdrawnRowErased, "while it is withdrawn", 1],
    ["releases another tenant's key", releasesEveryTenants, "only its own tenant's", 1],
    ["releases a queued root's key only", releasesQueuedOnly, "a claimed root's", 1],
    ["drops the payload with the key", releaseDropsThePayload, "the row stays as it is", 1],
  ])("a store that %s fails", async (_what, breaking, named, count) => {
    const failed = await failedBy(breaking);

    expect(failed.filter((name) => name.includes(named))).toHaveLength(count);
  });
});
