import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/index.js";
import { RecoveriesAtWork } from "../../src/infrastructure/recoveries-at-work.js";
import type { Turn } from "../../src/turns/index.js";

const recordOf = (id: string, workflow = "w"): Turn =>
  ({ id, runId: id, tenantId: "acme", workflow }) as Turn;

describe("RecoveriesAtWork", () => {
  it("starts a recovery once, joins one already in flight, and returns undefined for another app", async () => {
    let end = (): void => undefined;
    const recoverRoot = vi.fn(
      (_record: Turn, _signal: AbortSignal, onTaken?: () => void) =>
        new Promise<void>((resolve) => {
          onTaken?.();
          end = resolve;
        }),
    );
    const onEnded = vi.fn();
    const atWork = new RecoveriesAtWork({
      workflows: new Map([["w", recoverRoot]]),
      signal: new AbortController().signal,
      log: vi.fn(),
      onEnded,
    });

    expect(atWork.joined(recordOf("other", "unknown"))).toBeUndefined();
    expect(atWork.start(recordOf("other", "unknown"))).toBe(false);

    const first = atWork.joined(recordOf("r-1"));
    const second = atWork.joined(recordOf("r-1"));
    expect(first?.isJoined).toBe(false);
    expect(second?.isJoined).toBe(true);
    expect(second?.done).toBe(first?.done);
    expect(atWork.start(recordOf("r-1"))).toBe(false);
    expect(recoverRoot).toHaveBeenCalledOnce();

    end();
    await atWork.settled();
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it("tracks isTaken and resolves settled before done when onTaken fires", async () => {
    let take = (): void => undefined;
    let end = (): void => undefined;
    const atWork = new RecoveriesAtWork({
      workflows: new Map([
        [
          "w",
          (_record: Turn, _signal: AbortSignal, onTaken?: () => void) =>
            new Promise<void>((resolve) => {
              take = () => onTaken?.();
              end = resolve;
            }),
        ],
      ]),
      signal: new AbortController().signal,
      log: vi.fn(),
      onEnded: vi.fn(),
    });

    const started = atWork.joined(recordOf("r-1"));
    let isSettled = false;
    void started?.settled.then(() => {
      isSettled = true;
    });
    await Promise.resolve();
    expect(started?.isTaken()).toBe(false);
    expect(isSettled).toBe(false);

    take();
    await started?.settled;
    expect(started?.isTaken()).toBe(true);
    expect(isSettled).toBe(true);

    let allSettled = false;
    const waiting = atWork.settled().then(() => {
      allSettled = true;
    });
    await new Promise((next) => setImmediate(next));
    expect(allSettled).toBe(false);

    end();
    await waiting;
    expect(allSettled).toBe(true);
  });

  it("logs failures except hand-overs and still calls onEnded", async () => {
    const log = vi.fn();
    const onEnded = vi.fn();
    const handed = new ExecutionLeaseLostError({ rootExecutionId: "r-1" });
    const boom = new Error("boom");
    let next: Error = handed;
    const atWork = new RecoveriesAtWork({
      workflows: new Map([["w", () => Promise.reject(next)]]),
      signal: new AbortController().signal,
      log,
      onEnded,
    });

    atWork.start(recordOf("r-1"));
    await atWork.settled();
    expect(log).not.toHaveBeenCalled();
    expect(onEnded).toHaveBeenCalledTimes(1);

    next = boom;
    atWork.start(recordOf("r-2"));
    await atWork.settled();
    expect(log).toHaveBeenCalledOnce();
    expect(onEnded).toHaveBeenCalledTimes(2);
  });
});
