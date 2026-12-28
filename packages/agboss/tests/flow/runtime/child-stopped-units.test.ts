/** #1861 — what a child that failed ends with, asked of its tree's marks before anything is undone. */
import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../../src/app/lease-stopped.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { stoppedEndOf } from "../../../src/flow/runtime/child-stopped.js";
import { giveUp } from "../../../src/flow/runtime/given-up.js";
import type { ChildTreeRefusal } from "../../../src/flow/runtime/remote/child-tree.js";

const STOPPED = new ExecutionStoppedError({ message: "the tree was stopped" });
const CANCELLED = new ExecutionCancelledError({ message: "the tree was cancelled" });
const PAUSED = new ExecutionPausedError({ message: "the tree was paused" });
const UNREAD: ChildTreeRefusal = { error: PAUSED, isUnread: true };
const DECLINED = new Error("the card was declined");

const givenUp = (): AbortSignal => {
  const launch = new AbortController();
  giveUp(launch);
  return launch.signal;
};

function askedWith(...answers: readonly (ChildTreeRefusal | undefined)[]) {
  const left = [...answers];
  const refusalOf = vi.fn((_child: unknown) => {
    if (left.length === 0) return Promise.reject(new Error("unexpected refusalOf call"));
    return Promise.resolve(left.shift());
  });
  const sleep = vi.fn((_wait: number, _signal: AbortSignal) => Promise.resolve());
  const lost = new AbortController();
  const lease = { signal: lost.signal };
  const parent = {
    frame: { execution: { tenant: { tenantId: "acme" }, lease } },
    deps: { remoteChildren: { tree: { refusalOf }, clock: { sleep } } },
  };
  const end = (error: unknown, signal = new AbortController().signal): Promise<unknown> =>
    stoppedEndOf(parent as never, { rootExecutionId: "root-1" } as never, error, signal);
  return { end, refusalOf, sleep, lost };
}

describe("#1861: stoppedEndOf", () => {
  it("in a stopped tree a child that failed is stopped, whatever it failed with", async () => {
    const { end, refusalOf } = askedWith({ error: STOPPED });
    expect(await end(DECLINED)).toBe(STOPPED);
    expect(refusalOf).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
  });

  it("a cancel after the stop is a cancel, and leaves any other failure as it is", async () => {
    expect(await askedWith({ error: CANCELLED }).end(STOPPED)).toBe(CANCELLED);
    expect(await askedWith({ error: CANCELLED }).end(DECLINED)).toBe(DECLINED);
  });

  it("a pause ends nothing, and without a mark the failure stays", async () => {
    expect(await askedWith({ error: PAUSED }).end(DECLINED)).toBe(DECLINED);
    expect(await askedWith(undefined).end(DECLINED)).toBe(DECLINED);
  });

  it("while the store does not answer it is asked again, waiting twice as long each time, thirty seconds at most", async () => {
    const { end, sleep } = askedWith(...Array.from({ length: 7 }, () => UNREAD), {
      error: STOPPED,
    });
    expect(await end(DECLINED)).toBe(STOPPED);
    expect(sleep.mock.calls.map(([wait]) => wait)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000,
    ]);
  });

  it("aborted meanwhile: the run's own stop decides, else the failure stays", async () => {
    const stopped = AbortSignal.abort(STOPPED);
    const { end, refusalOf } = askedWith(UNREAD);
    expect(await end(DECLINED, stopped)).toBe(STOPPED);
    expect(refusalOf).not.toHaveBeenCalled();
    expect(await end(DECLINED, AbortSignal.abort(new Error("other")))).toBe(DECLINED);
  });

  it("a child given up by its launch is asked for all the same: stopped in a stopped tree, else the failure stays", async () => {
    const { end, sleep, lost } = askedWith(UNREAD, UNREAD, { error: STOPPED });
    expect(await end(CANCELLED, givenUp())).toBe(STOPPED);
    // the waits are on the lease, never on the signal that is aborted already
    expect(sleep.mock.calls).toEqual([
      [1000, lost.signal],
      [2000, lost.signal],
    ]);
    expect(await askedWith(undefined).end(CANCELLED, givenUp())).toBe(CANCELLED);
  });

  it("the lease lost before the store answered: handed over, no end is told and nothing undone", async () => {
    const { end, sleep, lost } = askedWith(UNREAD);
    const reason = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    sleep.mockImplementation(() => {
      lost.abort(reason);
      return Promise.resolve();
    });
    await expect(end(CANCELLED, givenUp())).rejects.toBe(reason);
    expect(sleep).toHaveBeenCalledOnce();
  });

  it("a child whose own undo failed is told as that, in a stopped tree too", async () => {
    const failed = Object.create(ExecutionError.CompensationFailed.prototype) as Error;
    const { end, refusalOf } = askedWith({ error: STOPPED });
    expect(await end(failed)).toBe(failed);
    expect(refusalOf).not.toHaveBeenCalled();
  });

  it("without an application's instance there are no marks to ask", async () => {
    const parent = { deps: {}, frame: {} };
    const { signal } = new AbortController();
    expect(await stoppedEndOf(parent as never, {} as never, DECLINED, signal)).toBe(DECLINED);
  });

  it("a handed-over error returns immediately without reading the tree's marks", async () => {
    const { end, refusalOf } = askedWith({ error: STOPPED });
    const handedOver = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    expect(await end(DECLINED, AbortSignal.abort(handedOver))).toBe(DECLINED);
    expect(refusalOf).not.toHaveBeenCalled();
  });

  it("a given-up child whose parent has no lease still reads the tree's marks using a fresh live signal", async () => {
    const refusalOf = vi.fn(() => Promise.resolve({ error: STOPPED }));
    const sleep = vi.fn(() => Promise.resolve());
    const parent = {
      frame: { execution: { tenant: { tenantId: "acme" }, lease: undefined } },
      deps: { remoteChildren: { tree: { refusalOf }, clock: { sleep } } },
    };
    const result = await stoppedEndOf(
      parent as never,
      { rootExecutionId: "root-1" } as never,
      CANCELLED,
      givenUp(),
    );
    expect(result).toBe(STOPPED);
    expect(refusalOf).toHaveBeenCalledOnce();
  });
});
