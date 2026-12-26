/** #1850, #1878: what a take does about a holder lost before it: the note that the tree is read first, then the loss, and no lease without it. */
import { describe, expect, it, vi } from "vitest";
import { GivenUpWhy } from "../../src/app/lease-abandon.js";
import { lossNoted } from "../../src/app/loss-noted.js";
import type { LeaseTake, LeaseTaking } from "../../src/app/execution-leases.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const CHILD = { tenantId: "acme", rootExecutionId: "child-1" };
const ROOT = { tenantId: "acme", rootExecutionId: "root-1" };
const LEASE = asFixture<ExecutionLease>({ ...CHILD, token: 5, takenOverFrom: { token: 4 } });
const TAKE: LeaseTake = {
  reason: LeaseTakeoverReason.RemoteChild,
  rootExecutionId: "root-1",
  isReading: true,
};

function rigOf({ isAtLimit = false } = {}) {
  const calls: string[] = [];
  const told = (name: string) => () => {
    calls.push(name);
    return Promise.resolve();
  };
  const reading = { streak: undefined, isAtLimit, read: vi.fn(told("read")) };
  const noteReading = vi.fn(() => {
    calls.push("note");
    return Promise.resolve<typeof reading | undefined>(reading);
  });
  const onLost = vi.fn(told("loss"));
  const keepGivenUp = vi.fn(told("lives"));
  const taking = asFixture<LeaseTaking>({ noteReading, onLost, keepGivenUp });
  return { calls, reading, noteReading, onLost, keepGivenUp, taking };
}

const OWN = { tree: ROOT, executionId: "child-1", token: 5 };

describe("#1850, #1878: a take after a lost holder", () => {
  it("over nobody writes nothing", async () => {
    const { taking, calls } = rigOf();
    const free = asFixture<ExecutionLease>({ ...CHILD, token: 5 });

    expect(await lossNoted(taking, CHILD, free, TAKE)).toEqual({});
    expect(calls).toEqual([]);
  });

  it("notes that the tree is read before the loss is written down, which reads it", async () => {
    const { taking, calls, reading, onLost, noteReading } = rigOf();

    expect(await lossNoted(taking, CHILD, LEASE, TAKE)).toEqual({ reading });
    expect(calls).toEqual(["note", "loss"]);
    expect(noteReading).toHaveBeenCalledWith(LEASE, TAKE);
    expect(onLost).toHaveBeenCalledWith(CHILD, false);
  });

  it("the take's own word about the loss goes before the taker's", async () => {
    const { taking, onLost } = rigOf();
    const own = vi.fn(() => Promise.resolve());

    await lossNoted(taking, CHILD, LEASE, { ...TAKE, onLost: own });

    expect(own).toHaveBeenCalledWith(false);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("a take that reads no more of the tree is done reading with the loss", async () => {
    const { taking, calls } = rigOf();

    expect(await lossNoted(taking, CHILD, LEASE, { ...TAKE, isReading: false })).toEqual({});
    expect(calls).toEqual(["note", "loss", "read"]);
  });

  it("at the limit the loss is written without another look at the tree", async () => {
    const { taking, onLost } = rigOf({ isAtLimit: true });

    await lossNoted(taking, CHILD, LEASE, TAKE);

    expect(onLost).toHaveBeenCalledWith(CHILD, true);
  });

  it("a loss that cannot be written gives no lease, and this process says that it lives", async () => {
    const { taking, calls, reading, onLost, keepGivenUp } = rigOf();
    onLost.mockRejectedValue(new Error("the store is down"));
    reading.read.mockRejectedValue(new Error("the store is down"));

    expect(await lossNoted(taking, CHILD, LEASE, TAKE)).toBeUndefined();
    expect(calls).toEqual(["note", "lives"]);
    expect(reading.read).toHaveBeenCalledOnce();
    expect(keepGivenUp).toHaveBeenCalledWith(OWN, GivenUpWhy.Unreached);
  });

  it("a note that cannot be written rejects with the loss untold, and this process says that it lives", async () => {
    const { taking, onLost, noteReading, keepGivenUp } = rigOf();
    const down = new Error("the store is down");
    noteReading.mockRejectedValue(down);

    await expect(lossNoted(taking, CHILD, LEASE, TAKE)).rejects.toBe(down);
    expect(onLost).not.toHaveBeenCalled();
    expect(keepGivenUp).toHaveBeenCalledWith(OWN, GivenUpWhy.Unreached);
  });

  it("a root's own lease names the root, and without a limit there is nothing to note", async () => {
    const { onLost, keepGivenUp } = rigOf();
    onLost.mockRejectedValueOnce(new Error("the store is down"));
    const taking = asFixture<LeaseTaking>({ onLost, keepGivenUp });
    const take = { reason: LeaseTakeoverReason.Recovered, isReading: true };
    const lease = asFixture<ExecutionLease>({ ...ROOT, token: 2, takenOverFrom: { token: 1 } });

    expect(await lossNoted(taking, ROOT, lease, take)).toBeUndefined();
    expect(keepGivenUp).toHaveBeenCalledWith(
      { tree: ROOT, executionId: "root-1", token: 2 },
      GivenUpWhy.Unreached,
    );
    expect(await lossNoted(taking, ROOT, lease, take)).toEqual({ reading: undefined });
  });

  it("works when keepGivenUp and noteReading are absent", async () => {
    const onLost = vi.fn(() => Promise.resolve());
    const taking = asFixture<LeaseTaking>({ onLost });
    const take = { reason: LeaseTakeoverReason.Recovered, isReading: false };
    const lease = asFixture<ExecutionLease>({ ...ROOT, token: 2, takenOverFrom: { token: 1 } });

    expect(await lossNoted(taking, ROOT, lease, take)).toEqual({});
    onLost.mockRejectedValueOnce(new Error("the store is down"));
    expect(await lossNoted(taking, ROOT, lease, take)).toBeUndefined();
  });
});
