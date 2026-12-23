/**
 * Review 0.1.4 C7 and PR review F4: root workers that fail to start (their module, their parts) are logged — never an unhandled
 * rejection, which ends a Node process —, the instance's stop still answers, and its probes report it unhealthy: a Worker that
 * claims nothing never looks healthy.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { rootWorkersOf } from "../../src/application/root-worker-start.js";
import { HealthComponentKind, HealthStatus } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import { JobSearchApplication } from "./fixtures/run-input.workflow.js";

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
      expect(workers.startFailure()).toContain("the root workers could not be made");
      await expect(workers.stop()).resolves.toBeUndefined();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  const worker = testWith(JobSearchApplication, { instances: [{ role: ExecutionRole.Worker }] });

  worker(
    "F4: a Worker instance whose root workers did not start is unhealthy, with the reason",
    async ({ app }) => {
      await app.ready();

      await vi.waitFor(
        async () => {
          expect((await app.checkLiveness()).status).toBe(HealthStatus.Unhealthy);
        },
        { timeout: 8000 },
      );
      const report = await app.checkReadiness();
      expect(report.isReady).toBe(false);
      expect(report.components).toContainEqual(
        expect.objectContaining({
          kind: HealthComponentKind.Application,
          status: HealthStatus.Unhealthy,
          reason: expect.stringContaining("the root workers could not be made") as unknown,
        }),
      );
    },
  );
});
