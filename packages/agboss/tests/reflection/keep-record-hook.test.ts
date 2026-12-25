/** #1664: the history's save of an ended run calls the reflection recorder, even when no history is kept. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keepExecutionRecord } from "../../src/app/execution-history.js";
import { CarriedOrder, carryRecords } from "../../src/flow/runtime/carried-records.js";
import { executionScopeOf } from "../../src/flow/runtime/carried-scope.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { asFixture } from "../helpers/as-fixture.js";
import { visit } from "./run-facts.js";

const reflected = vi.fn();
let unreadable = false;

vi.mock("../../src/app/checkpoint-readable.js", () => ({
  keptValuesOf: () =>
    Promise.resolve({ values: {}, flag: unreadable ? { checkpointUnreadable: true } : {} }),
}));
vi.mock("../../src/app/reflection-hook.js", () => ({
  reflectEnded: (...args: unknown[]) => {
    reflected(...args);
  },
}));

const state = asFixture<never>({ tenantId: "acme", runId: "run-1" });
const NOW = new Date("2026-12-23T10:00:07.000Z");
const end = { status: ExecutionHistoryStatus.Finished };

const depsOf = (more: object) =>
  asFixture<never>({ clock: { now: () => NOW }, log: { warn: vi.fn() }, ...more });

beforeEach(() => {
  reflected.mockClear();
  unreadable = false;
});

describe("keepExecutionRecord and the reflection recorder (#1664)", () => {
  it("calls the recorder with the run's values and the instance's time, with no history kept", async () => {
    const deps = depsOf({ reflection: {} });

    await keepExecutionRecord(deps, state, end);

    expect(reflected).toHaveBeenCalledTimes(1);
    expect(reflected).toHaveBeenCalledWith(deps, state, {}, expect.objectContaining(end), NOW);
  });

  it("hands it the visit that ended the run, taken off the failure before the record is made (#899)", async () => {
    const error = new Error("x");
    const steps = [visit("clerk", 5)];
    carryRecords(error, { steps }, CarriedOrder.After, executionScopeOf("run-1"));
    const failed = { status: ExecutionHistoryStatus.Failed, error };

    await keepExecutionRecord(depsOf({ reflection: {} }), state, failed);

    const [, , , given] = reflected.mock.calls[0] ?? [];
    expect(given).toMatchObject({ error, failedVisit: { steps } });
  });

  it("does nothing, and reads no checkpoint, when the instance records nothing", async () => {
    await keepExecutionRecord(depsOf({}), state, end);

    expect(reflected).not.toHaveBeenCalled();
  });

  it("ends the run though its rollup cannot be made: a warning, without the error's text", async () => {
    reflected.mockImplementationOnce(() => {
      throw new Error("secret");
    });
    const warn = vi.fn();

    await expect(
      keepExecutionRecord(depsOf({ reflection: {}, log: { warn } }), state, end),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "reflection.failed",
      expect.not.stringContaining("secret"),
      expect.objectContaining({ executionId: "run-1" }),
    );
  });

  it("leaves out a run whose checkpoint no key opens: it has no steps to count", async () => {
    unreadable = true;

    await keepExecutionRecord(depsOf({ reflection: {} }), state, end);

    expect(reflected).not.toHaveBeenCalled();
  });
});
