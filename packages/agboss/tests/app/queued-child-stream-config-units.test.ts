/**
 * #1613 / #1850 (shard `once-child-worker`): `passWaitOfChild` in `queued-child-stream-config.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { QueuedChildParts } from "../../src/app/remote/queued-child-failure.js";
import { passWaitOfChild } from "../../src/app/remote/queued-child-stream-config.js";
import { COMPENSATION_TIMEOUT } from "../../src/flow/compensation.js";
import { systemClock } from "../../src/infrastructure/clock.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  keepUnknownEffects: vi.fn(() => Promise.resolve([])),
  passWaitCtor: vi.fn(),
}));

vi.mock("../../src/flow/runtime/compensation/unknown-effects.js", () => ({
  keepUnknownEffects: mocks.keepUnknownEffects,
}));
vi.mock("../../src/run/pass-wait.js", () => ({
  PassWait: class {
    constructor(readonly options: Record<string, unknown>) {
      mocks.passWaitCtor(options);
    }
  },
}));

const ROW: QueuedChildExecution = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date(0),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("queued-child-stream-config: passWaitOfChild", () => {
  it("passes exact tree, defaults clock and timeout, and wires onUnstored only when compensation.trees is defined", async () => {
    const interruption = new AbortController().signal;
    const parts = asFixture<QueuedChildParts>({ interruption });
    const lease = asFixture<HeldExecutionLease>({
      scopeKey: "scope-1",
      signal: new AbortController().signal,
    });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const stepEntries = {};

    passWaitOfChild(parts, ROW, asFixture<AppDeps>({ log, stepEntries }), lease);
    expect(mocks.passWaitCtor).toHaveBeenLastCalledWith({
      tree: { tenantId: "acme", rootExecutionId: "root-1" },
      executionId: "child-1",
      scopeKey: "scope-1",
      stepEntries,
      lease,
      clock: systemClock,
      timeout: COMPENSATION_TIMEOUT,
      cleanupBound: undefined,
      interruption,
      log,
      onUnstored: undefined,
    });

    const trees = { findByIdInTree: vi.fn(), saveIfAbsentInTree: vi.fn() };
    const customClock = { now: () => new Date(1), sleep: vi.fn() };
    const cleanupBound = {};
    passWaitOfChild(
      parts,
      ROW,
      asFixture<AppDeps>({
        log,
        stepEntries,
        clock: customClock,
        compensation: { trees, timeout: 1234 },
      }),
      lease,
      cleanupBound,
    );
    const options = mocks.passWaitCtor.mock.calls[1]?.[0] as {
      clock: unknown;
      timeout: number;
      cleanupBound: unknown;
      onUnstored: (e: unknown) => Promise<void>;
    };
    expect(options.clock).toBe(customClock);
    expect(options.timeout).toBe(1234);
    expect(options.cleanupBound).toBe(cleanupBound);

    const effects = [{ name: "pay", executionId: "child-1" }];
    await options.onUnstored(effects);
    expect(mocks.keepUnknownEffects).toHaveBeenCalledExactlyOnceWith(
      { trees, tree: { tenantId: "acme", rootExecutionId: "root-1" } },
      "child-1",
      effects,
    );
  });
});
