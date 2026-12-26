import { describe, expect, it, vi } from "vitest";
import { assertNotOwnExecution, assertNotOwnThread } from "../../src/app/own-execution.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { inPassOf } from "../../src/flow/runtime/outside-step.js";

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
});
