import { describe, expect, it, vi } from "vitest";
import { assertNotOwnExecution, assertNotOwnThread } from "../../src/app/own-execution.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { askingTrees, inPassOf, outsideStep } from "../../src/flow/runtime/outside-step.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("own-execution", () => {
  it("assertNotOwnExecution checks both rootExecutionId and tenantId", async () => {
    const own = { tenantId: "acme", rootExecutionId: "r-1" };
    await inPassOf(own, () => {
      expect(() => {
        assertNotOwnExecution({ tenantId: "other", rootExecutionId: "r-1" }, "t-1");
      }).not.toThrow();

      let thrown: unknown;
      try {
        assertNotOwnExecution(own, "t-1");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(PauseError.OwnExecution);
      expect((thrown as Error).message).toBe(
        'a step or an observer\'s hook of thread "t-1" cannot lift the pause of its own execution: call app.unpause from outside it. A step may end its execution: app.stop and app.cancel work from there',
      );
      return Promise.resolve();
    });
  });

  it("assertNotOwnThread skips other tenants and tolerates missing records", async () => {
    const findByTenantIdAndRunId = vi.fn(() => Promise.resolve(undefined));
    const records = { findByTenantIdAndRunId };

    await inPassOf({ tenantId: "other", rootExecutionId: "r-1" }, async () => {
      await assertNotOwnThread(records, { tenantId: "acme", threadId: "t-1" });
    });
    expect(findByTenantIdAndRunId).not.toHaveBeenCalled();

    await inPassOf({ tenantId: "acme", rootExecutionId: "r-1" }, async () => {
      await assertNotOwnThread(records, { tenantId: "acme", threadId: "t-1" });
    });
    expect(findByTenantIdAndRunId).toHaveBeenCalledOnce();
  });

  it("outside-step closes a pass asker when inPassOf ends and reads currentFrame when inside one", async () => {
    const own = { tenantId: "acme", rootExecutionId: "r-pass" };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let lateTrees: Promise<readonly { tenantId: string; rootExecutionId: string }[]> | undefined;
    await inPassOf(own, async () => {
      expect(askingTrees()).toStrictEqual([own]);
      lateTrees = outsideStep(async () => {
        expect(askingTrees()).toStrictEqual([own]);
        await gate;
        return askingTrees();
      });
      await Promise.resolve();
    });
    release();
    expect(await lateTrees).toStrictEqual([]);

    const frame = asFixture<FrameSpec>({
      execution: {
        executionId: "r-frame",
        threadId: "t-1",
        tenant: { tenantId: "acme" },
        signal: new AbortController().signal,
      },
      step: {
        nodeId: "n",
        visitNumber: 1,
        copyNumber: 1,
        idempotencyKey: "k",
      },
      whole: new AbortController().signal,
      services: {},
    });
    await inPassOf(own, () =>
      runInFrame(frame, () => {
        expect(askingTrees()).toStrictEqual([{ tenantId: "acme", rootExecutionId: "r-frame" }]);
        return Promise.resolve();
      }),
    );
  });
});
