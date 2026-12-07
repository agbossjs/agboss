/**
 * #1471 — a run's new id is kept with the keys an erasure finds its tree by: the owner and the thread, and a
 * run with no application to keep ids in gets a random one, kept nowhere.
 */
import { describe, expect, it } from "vitest";
import type { ExecutionIds } from "../../src/infrastructure/clock.js";
import { newRunId } from "../../src/run/new-run-id.js";

describe("#1471: newRunId", () => {
  it("claims the id with the tenant and the keys it is given", async () => {
    const asked: unknown[] = [];
    const ids: ExecutionIds = {
      newExecutionId: (tenantId, keys) => {
        asked.push([tenantId, keys]);
        return Promise.resolve("execution-7");
      },
    };

    const id = await newRunId({ executionIds: ids }, "acme", { ownerId: "u-1", threadId: "t-1" });

    expect(id).toBe("execution-7");
    expect(asked).toStrictEqual([["acme", { ownerId: "u-1", threadId: "t-1" }]]);
  });

  it("with no application's ids, mints a random one and keeps none", async () => {
    const first = await newRunId({}, "acme", { threadId: "t-1" });
    const second = await newRunId({}, "acme", { threadId: "t-1" });
    expect(first).not.toBe("");
    expect(second).not.toBe(first);
  });
});
