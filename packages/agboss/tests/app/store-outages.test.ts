/** #1878: which failures of a store call explain that a tree lost its holder, for which trees, and for how long. */
import { describe, expect, it } from "vitest";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { StoreOutages } from "../../src/app/store-outages.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseLostError, StoreOutcomeSource } from "../../src/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { waitOf } from "../../src/infrastructure/clock.js";
import { seconds } from "../../src/units/index.js";

const call = { store: "database", operation: "read" };
const unavailable = (source: StoreOutcomeSource) => new StoreError.Unavailable({ ...call, source });
const TREE = ["root-1", "thread-1"];

/** Whether a call with `args` that failed so explains a takeover of `TREE`. */
function explained(
  error: unknown,
  contract: typeof ExecutionLeaseRepository | typeof ExecutionRecordRepository,
  args: readonly unknown[] = ["acme"],
  { leaseExecutionId, operation = "renew" }: { leaseExecutionId?: string; operation?: string } = {},
): boolean {
  const outages = new StoreOutages(new VirtualClock());
  outages.saw({ contract, operation, args, leaseExecutionId }, error);
  return outages.explains(TREE);
}

describe("#1878: what says that a store could not be reached", () => {
  it.each([
    [
      "a call not answered",
      new StoreError.CallTimeout({
        ...call,
        timeout: seconds(10),
        source: StoreOutcomeSource.Command,
      }),
    ],
    [
      "an answer lost",
      new StoreError.OutcomeUnknown({ ...call, source: StoreOutcomeSource.Transport }),
    ],
    ["a connection never had", unavailable(StoreOutcomeSource.Transport)],
    ["the driver's own timeout", unavailable(StoreOutcomeSource.Command)],
  ])("%s, of any store", (_, error) => {
    expect(explained(error, ExecutionRecordRepository)).toBe(true);
    expect(explained(error, ExecutionLeaseRepository)).toBe(true);
  });

  it.each([
    ["an answer of the store that it takes nothing now", unavailable(StoreOutcomeSource.Store)],
    ["a lock another process holds", new StoreError.LockTimeout(call)],
    ["the driver's plain error", new Error("ECONNRESET")],
  ])("%s, of the lease store only", (_, error) => {
    expect(explained(error, ExecutionRecordRepository)).toBe(false);
    expect(explained(error, ExecutionLeaseRepository)).toBe(true);
  });

  it.each(["acquire", "renew", "yield", "reclaim", "release", "retire"])(
    "the driver's plain error at %s, which a lease depends on",
    (operation) => {
      const error = new Error("ECONNRESET");
      expect(explained(error, ExecutionLeaseRepository, ["acme"], { operation })).toBe(true);
    },
  );

  it("not a look of the lease store that ends no holder, unless the store was not reached", () => {
    const look = { operation: "findWaitingRows" };
    const wrong = new Error("no such column");
    const unreached = unavailable(StoreOutcomeSource.Transport);

    expect(explained(wrong, ExecutionLeaseRepository, ["acme"], look)).toBe(false);
    expect(explained(unreached, ExecutionLeaseRepository, ["acme"], look)).toBe(true);
  });

  it("never a refusal of the lease store", () => {
    const refused = new ExecutionLeaseLostError({ rootExecutionId: "root-2" });

    expect(explained(refused, ExecutionLeaseRepository)).toBe(false);
  });
});

describe("#1878: a call for the tree itself explains nothing", () => {
  const error = unavailable(StoreOutcomeSource.Transport);

  it.each([
    ["by its id", ["acme", "root-1"]],
    ["by its thread", [{ tenantId: "acme", threadId: "thread-1" }]],
    ["by its lease", [{ tenantId: "acme", rootExecutionId: "root-1", token: 3 }, 30_000]],
    ["by the thread of its checkpoints", [{ configurable: { thread_id: "root-1" } }]],
    ["by the thread of a child of it", [{ configurable: { thread_id: "root-1/child/c-1" } }]],
  ])("named %s", (_, args) => {
    expect(explained(error, ExecutionLeaseRepository, args)).toBe(false);
  });

  it("made under its lease, whatever it names", () => {
    expect(
      explained(error, ExecutionRecordRepository, ["acme", "key-1"], {
        leaseExecutionId: "root-1",
      }),
    ).toBe(false);
    expect(
      explained(error, ExecutionRecordRepository, ["acme", "key-1"], {
        leaseExecutionId: "root-2",
      }),
    ).toBe(true);
  });

  it("and hides none for another tree, however many there are", () => {
    const outages = new StoreOutages(new VirtualClock());
    const saw = (id: string) => {
      outages.saw(
        { contract: ExecutionLeaseRepository, operation: "renew", args: ["acme", id] },
        error,
      );
    };
    saw("root-2");
    for (let times = 0; times < 500; times += 1) saw("root-1");

    expect(outages.explains(TREE)).toBe(true);
  });

  it("ignores non-id arguments, exact key names only, depth > 2, and long strings", () => {
    const sentinel = ["Stryker was here"];
    const longId = "x".repeat(201);
    const exactId = "y".repeat(200);
    expect(explained(error, ExecutionLeaseRepository, [null, undefined, 42, false])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [null])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [undefined])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [[{ runId: "root-1" }]])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [{ my_run_id: "root-1" }])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [{ run_id_extra: "root-1" }])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [{ a: { b: { runId: "root-1" } } }])).toBe(
      true,
    );
    expect(explained(error, ExecutionLeaseRepository, [{ other: "x" }])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [longId])).toBe(true);
    expect(explained(error, ExecutionLeaseRepository, [exactId])).toBe(true);

    const outages = new StoreOutages(new VirtualClock());
    for (const args of [
      [null],
      [undefined],
      [{ other: "x" }],
      [{ a: { b: { runId: "root-1" } } }],
      [longId],
    ]) {
      outages.saw({ contract: ExecutionLeaseRepository, operation: "renew", args }, error);
      expect(outages.explains(sentinel)).toBe(true);
    }
    const longOnly = new StoreOutages(new VirtualClock());
    longOnly.saw({ contract: ExecutionLeaseRepository, operation: "renew", args: [longId] }, error);
    expect(longOnly.explains([longId])).toBe(true);
    const exactOnly = new StoreOutages(new VirtualClock());
    exactOnly.saw(
      { contract: ExecutionLeaseRepository, operation: "renew", args: [exactId] },
      error,
    );
    expect(exactOnly.explains([exactId])).toBe(false);
  });

  it("remembers at most 100 calls, evicting the least recently seen", () => {
    const sawOn = (outages: StoreOutages, id: string) => {
      outages.saw({ contract: ExecutionLeaseRepository, operation: "renew", args: [id] }, error);
    };

    const exact = new StoreOutages(new VirtualClock());
    for (let i = 1; i <= 100; i += 1) sawOn(exact, `other-${String(i)}`);
    const exceptFirst = Array.from({ length: 99 }, (_, i) => `other-${String(i + 2)}`);
    expect(exact.explains(exceptFirst)).toBe(true);

    // 101st evicts other-1
    sawOn(exact, "other-101");
    expect(exact.explains([...exceptFirst, "other-101"])).toBe(false);

    // refreshing other-1 keeps it past eviction of other-2
    const lru = new StoreOutages(new VirtualClock());
    for (let i = 1; i <= 100; i += 1) sawOn(lru, `other-${String(i)}`);
    sawOn(lru, "other-1");
    sawOn(lru, "other-101");
    const exceptFirstLru = [
      ...Array.from({ length: 99 }, (_, i) => `other-${String(i + 2)}`),
      "other-101",
    ];
    expect(lru.explains(exceptFirstLru)).toBe(true);
  });
});

describe("#1878: how long a failure explains a takeover", () => {
  it("a lease and a sweep", async () => {
    const clock = new VirtualClock();
    const outages = new StoreOutages(clock);
    const error = unavailable(StoreOutcomeSource.Transport);
    outages.saw({ contract: ExecutionLeaseRepository, operation: "renew", args: ["acme"] }, error);

    await clock.advance(waitOf(EXECUTION_LEASE + SWEEP_EVERY));
    expect(outages.explains(TREE)).toBe(true);
    await clock.advance(waitOf(1));
    expect(outages.explains(TREE)).toBe(false);
  });
});
