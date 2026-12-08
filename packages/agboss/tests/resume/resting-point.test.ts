import { asFixture } from "../helpers/as-fixture.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";

/**
 * #1465 where a root that is not at a pause rests, over a stub checkpoint: the node the checkpoint goes to next, else
 * the last it visited, else nothing (the decision then fails closed). The checkpoint is read of the run's own thread.
 */

const getState = vi.fn();
const readingGraphOf = vi.fn((_deps: unknown) => ({ getState }));

vi.mock("../../src/run/run-budgets.js", () => ({
  readingGraphOf: (deps: unknown) => readingGraphOf(deps),
}));

const { restingPointOfRoot } = await import("../../src/app/resting-point.js");

const DEPS: AppDeps = asFixture<AppDeps>({ marker: "deps" });
const ROOT = { tenantId: "default", runId: "run-7", workflow: "offer-workflow" };

const restsAt = (values: object) => {
  getState.mockResolvedValue({ values });
  return restingPointOfRoot(DEPS, ROOT);
};

describe("restingPointOfRoot (#1465)", () => {
  beforeEach(() => {
    getState.mockReset();
    readingGraphOf.mockClear();
  });

  it("reads the checkpoint of the run's thread with the app's own deps", async () => {
    await restsAt({ next: "approve" });
    expect(readingGraphOf).toHaveBeenCalledWith(DEPS);
    expect(getState).toHaveBeenCalledWith({
      configurable: { thread_id: "run-7", tenant_id: "default" },
    });
  });

  it("is the node the checkpoint goes to next, under the root's workflow", async () => {
    await expect(restsAt({ next: "approve", path: ["a", "b"] })).resolves.toEqual({
      workflow: "offer-workflow",
      node: "approve",
    });
  });

  it("is the last node visited when the checkpoint names no next one", async () => {
    await expect(restsAt({ path: ["a", "b", "c"] })).resolves.toEqual({
      workflow: "offer-workflow",
      node: "c",
    });
  });

  it("treats an empty next as none", async () => {
    await expect(restsAt({ next: "", path: ["a", "b", "c"] })).resolves.toEqual({
      workflow: "offer-workflow",
      node: "c",
    });
  });

  it("is nothing when the checkpoint holds neither a next node nor a path", async () => {
    await expect(restsAt({})).resolves.toBeUndefined();
    await expect(restsAt({ path: [] })).resolves.toBeUndefined();
  });
});
