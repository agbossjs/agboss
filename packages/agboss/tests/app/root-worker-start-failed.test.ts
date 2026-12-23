/**
 * Review 0.1.4 C7: root workers that fail to start (their module, their parts) are logged — never an unhandled rejection, which
 * ends a Node process — and the instance's stop still answers.
 */
import { describe, expect, it, vi } from "vitest";
import { rootWorkersOf } from "../../src/application/root-worker-start.js";

vi.mock("../../src/app/remote/root-workers.js", () => ({
  startRootWorkers: () => {
    throw new Error("the root workers could not be made");
  },
}));

describe("review 0.1.4 C7: a failed start of the root workers", () => {
  it("C7: is logged, rejects nothing unhandled, and its stop answers", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const parts = { infrastructure: {}, log };
      const workflow = { deps: { config: { name: "wf" } }, runQueued: vi.fn() };

      const workers = rootWorkersOf(
        [workflow as never],
        parts as never,
        new AbortController().signal,
      );

      await vi.waitFor(
        () => {
          expect(log.error).toHaveBeenCalledWith(
            "root-queue.start-failed",
            expect.stringContaining("the root workers could not be made"),
          );
        },
        { timeout: 8000 },
      );
      await expect(workers.stop()).resolves.toBeUndefined();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
