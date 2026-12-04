/**
 * #1458: a tree continued under another configuration than the one that wrote its checkpoint has the values
 * the nodes will read checked against their DTOs; under the same configuration nothing is read but the record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  configHash: "build-hash",
  getState: vi.fn(),
  fit: vi.fn(),
}));

vi.mock("../../src/run/versions.js", () => ({
  executionVersions: () => ({ configHash: mocks.configHash }),
}));
vi.mock("../../src/run/run-budgets.js", () => ({
  readingGraphOf: () => ({ getState: mocks.getState }),
}));
vi.mock("../../src/flow/runtime/restored-values.js", () => ({
  assertRestoredValuesFit: mocks.fit,
}));

import { assertRestoredValuesFitOf } from "../../src/app/restored-check.js";

const state = { tenantId: "default", runId: "run-1" } as never;
const depsWith = (record: unknown) =>
  ({
    turns: { findByTenantIdAndRunId: vi.fn().mockResolvedValue(record) },
    graph: "graph",
  }) as never;

beforeEach(() => {
  mocks.getState.mockReset();
  mocks.fit.mockReset();
});

describe("#1458: assertRestoredValuesFitOf", () => {
  it.each([
    ["no record", undefined],
    ["a record with no configHash", {}],
    ["a record with a null configHash", { configHash: null }],
    ["a record of this build's configuration", { configHash: "build-hash" }],
  ])("%s reads nothing from the checkpoint", async (_name, record) => {
    await assertRestoredValuesFitOf(depsWith(record), state);

    expect(mocks.getState).not.toHaveBeenCalled();
    expect(mocks.fit).not.toHaveBeenCalled();
  });

  it("a record of another configuration checks the checkpoint's scope against the DTOs", async () => {
    const scope = { "slot:1": { value: 1 } };
    mocks.getState.mockResolvedValue({ values: { scope } });
    const deps = depsWith({ configHash: "older-hash" });

    await assertRestoredValuesFitOf(deps, state);

    expect(mocks.getState).toHaveBeenCalledTimes(1);
    expect(mocks.fit).toHaveBeenCalledWith("graph", scope);
  });

  it("a checkpoint with no scope checks nothing; a failing check is the caller's", async () => {
    mocks.getState.mockResolvedValue({ values: {} });
    await assertRestoredValuesFitOf(depsWith({ configHash: "older-hash" }), state);
    expect(mocks.fit).not.toHaveBeenCalled();

    mocks.getState.mockResolvedValue({ values: { scope: {} } });
    mocks.fit.mockImplementation(() => {
      throw new Error("does not fit");
    });
    await expect(
      assertRestoredValuesFitOf(depsWith({ configHash: "older-hash" }), state),
    ).rejects.toThrow("does not fit");
  });
});
