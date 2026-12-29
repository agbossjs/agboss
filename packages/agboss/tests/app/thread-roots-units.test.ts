/**
 * #1609: the roots of a thread as its controls look for them (`thread-roots.ts`): the thread's records are read, twice as
 * many each time, until there are no more, and a root is live or open by its record's status alone.
 */
import { describe, expect, it, vi } from "vitest";
import {
  isLiveRoot,
  isOpenRoot,
  liveRootsOf,
  openRootsOf,
  ownRecordsOf,
} from "../../src/app/thread-roots.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";

const THREAD = { tenantId: "acme", threadId: "t" };
const recordOf = (runId: string | null, status: string, workflow = "w") => ({
  runId,
  status,
  workflow,
});
type Kept = ReturnType<typeof recordOf>;

const recordsOf = (kept: readonly Kept[]) => {
  const lastTurns = vi.fn((_tenant: string, _thread: string, limit: number) =>
    Promise.resolve(kept.slice(-limit) as never),
  );
  return { lastTurns, deps: { turns: { lastTurns }, config: { name: "w" } } as never };
};

const answered = (count: number): Kept[] =>
  Array.from({ length: count }, (_, at) => recordOf(`done-${String(at)}`, "answered"));

describe("#1609: the records of a thread", () => {
  it.each([
    ["none", 0, [100]],
    ["less than a page", 99, [100]],
    ["exactly a page: whether there are more is asked", 100, [100, 200]],
    ["more than two pages", 250, [100, 200, 400]],
  ])("%s are read to the first", async (_name, count, limits) => {
    const kept = answered(count);
    const { lastTurns, deps } = recordsOf(kept);

    expect(await ownRecordsOf(deps, THREAD)).toEqual(kept);
    expect(lastTurns.mock.calls).toEqual(limits.map((limit) => ["acme", "t", limit]));
  });

  it("are the workflow's own for a control of its thread, and every workflow's open roots for the holds", async () => {
    const kept = [
      recordOf("r-1", "running"),
      recordOf("r-2", "paused"),
      recordOf("r-3", "queued"),
      recordOf("r-4", "running", "other"),
      recordOf(null, "running"),
      ...answered(150),
    ];
    const { lastTurns, deps } = recordsOf(kept);

    expect((await liveRootsOf(deps, THREAD)).map(({ runId }) => runId)).toEqual(["r-1", "r-2"]);
    expect((await openRootsOf({ lastTurns }, THREAD)).map(({ runId }) => runId)).toEqual([
      "r-1",
      "r-2",
      "r-3",
      "r-4",
    ]);
  });
});

describe("#1609: a root by its record's status", () => {
  it("is live while it runs or rests, open while it also waits in the queue, and neither once it ended or with no run", () => {
    const { Running, Paused, Queued } = ExecutionRecordStatus;
    const statuses = Object.values(ExecutionRecordStatus);
    const those = (is: (record: never) => boolean, runId: string | null) =>
      statuses.filter((status) => is(recordOf(runId, status) as never));

    expect(those(isLiveRoot, "r")).toEqual([Running, Paused]);
    expect(those(isOpenRoot, "r")).toEqual([Running, Paused, Queued]);
    expect(those(isLiveRoot, null)).toEqual([]);
    expect(those(isOpenRoot, null)).toEqual([]);
  });
});
