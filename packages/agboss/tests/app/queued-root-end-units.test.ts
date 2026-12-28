/** #1850: who may end a queued root that no worker can start, and what its queue row becomes. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { failedStart, failedUnstartable } from "../../src/app/queued-root-end.js";
import { isUnbegun } from "../../src/app/unbegun-root.js";
import { RecordEnd } from "../../src/turns/index.js";

vi.mock("../../src/app/unbegun-root.js", () => ({ isUnbegun: vi.fn() }));

const STATE = { runId: "run-1", threadId: "t-1", tenantId: "default", startedVersion: "1.0.0" };
const ERROR = new Error("no input of its start");
const FAILED = { kind: "ended", status: "failed" };
const UNDER = { token: 7, holderInstanceId: "worker-a" };

/** The root's record at `status`, and its lease, held here. */
function site(status: string | undefined) {
  const at = { status };
  const recordNow = () =>
    at.status === undefined
      ? undefined
      : { id: "turn-1", threadId: "t-1", status: at.status, costUsd: 0.25 };
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(recordNow())),
    completeUnderLease: vi.fn((..._end: readonly unknown[]) => Promise.resolve(RecordEnd.Written)),
  };
  const enterStep = vi.fn(() => Promise.resolve(vi.fn()));
  const lease = { ...UNDER, leaseExecutionId: "run-1", enterStep };
  const failed = () => failedStart({ turns } as never, STATE, ERROR, lease as never);
  const unstartable = () => failedUnstartable({ turns } as never, STATE, ERROR, lease as never);
  return { at, failed, unstartable, turns, enterStep };
}

beforeEach(() => {
  vi.mocked(isUnbegun).mockReset().mockResolvedValue(true);
});

describe("#1850: failedStart, under the tree's lease", () => {
  it.each(["queued", "running"])(
    "a %s record is failed by a write that names the lease",
    async (status) => {
      const { failed, turns } = site(status);

      expect(await failed()).toEqual(FAILED);

      expect(turns.completeUnderLease.mock.calls).toEqual([
        ["turn-1", expect.objectContaining({ status: "failed", costUsd: 0.25 }), undefined, UNDER],
      ]);
    },
  );

  it("refused as another holder's: the row is not this worker's to end", async () => {
    const { at, failed, turns } = site("running");
    turns.completeUnderLease.mockImplementationOnce(() => {
      at.status = "answered";
      return Promise.resolve(RecordEnd.LeaseLost);
    });

    expect(await failed()).toBeUndefined();
  });

  it("refused over a record that ended: the row gets that end", async () => {
    const { at, failed, turns } = site("running");
    turns.completeUnderLease.mockImplementationOnce(() => {
      at.status = "answered";
      return Promise.resolve(RecordEnd.AlreadyEnded);
    });

    expect(await failed()).toEqual({ kind: "ended", status: "answered" });
  });

  it("a lease that is lost before the write hands over; any other failure of the write is thrown", async () => {
    const { failed, turns, enterStep } = site("running");
    enterStep.mockRejectedValueOnce(new ExecutionLeaseLostError({ rootExecutionId: "run-1" }));
    expect(await failed()).toBeUndefined();
    expect(turns.completeUnderLease).not.toHaveBeenCalled();

    const away = new Error("the store is away");
    turns.completeUnderLease.mockRejectedValueOnce(away);
    await expect(failed()).rejects.toBe(away);
  });

  it.each([
    ["paused", undefined],
    ["cancelled", { kind: "ended", status: "cancelled" }],
    [undefined, FAILED],
  ])("a record that says %s is not written", async (status, end) => {
    const { failed, turns } = site(status);

    expect(await failed()).toEqual(end);

    expect(turns.completeUnderLease).not.toHaveBeenCalled();
  });

  it("a record that cannot be read says nothing of whose the root is: it rejects", async () => {
    const { failed, turns } = site("running");
    const away = new Error("the store is away");
    turns.findByTenantIdAndRunId.mockRejectedValueOnce(away);

    await expect(failed()).rejects.toBe(away);
  });
});

describe("#1850, #1895: failedUnstartable, under the lease the payload was opened under", () => {
  it.each(["queued", "running"])("a %s root that never began is failed", async (status) => {
    const { unstartable, turns } = site(status);

    expect(await unstartable()).toEqual(FAILED);

    expect(turns.completeUnderLease.mock.calls[0]?.[3]).toEqual(UNDER);
  });

  it("a `running` one that began is left as it is: its steps may have paid, and recovery goes on with it", async () => {
    vi.mocked(isUnbegun).mockResolvedValue(false);
    const { unstartable, turns } = site("running");

    expect(await unstartable()).toBeUndefined();

    expect(turns.completeUnderLease).not.toHaveBeenCalled();
  });

  it("one that another worker took over is written by nobody here", async () => {
    const { unstartable, turns } = site("queued");
    turns.completeUnderLease.mockResolvedValueOnce(RecordEnd.LeaseLost);

    expect(await unstartable()).toBeUndefined();
  });

  it.each([
    ["answered", { kind: "ended", status: "answered" }],
    [undefined, FAILED],
  ])("a record that says %s gives the row its end", async (status, end) => {
    const { unstartable, turns } = site(status);

    expect(await unstartable()).toEqual(end);

    expect(turns.completeUnderLease).not.toHaveBeenCalled();
  });
});
