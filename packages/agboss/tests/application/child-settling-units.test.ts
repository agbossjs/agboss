/**
 * #1850 / #1859 (shard `once-child-worker`): `withSettling` (`child-settling.ts`) —
 * wires lease events/onLost/takeoverNotes (including when `workflows` is empty) and
 * memoizes `remoteChildren.tree` delegation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { childLossesOnly } from "../../src/app/root-loss-take.js";
import { withSettling, type ChildSettlingParts } from "../../src/application/child-settling.js";
import type { RemoteChildren } from "../../src/flow/runtime/remote/remote-child.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  executionLeasesOf: vi.fn(() => ({ tryHold: vi.fn(), pauseOf: vi.fn() })),
  takeoverNotesIn: vi.fn(() => ({ noteKey: "note" })),
  childTreeOf: vi.fn(),
  settledChildren: vi.fn(() => Promise.resolve([])),
  childRegistryOf: vi.fn(() => ({ depsOf: () => undefined })),
}));

vi.mock("../../src/app/execution-leases.js", async (orig) => ({
  ...(await orig<typeof import("../../src/app/execution-leases.js")>()),
  executionLeasesOf: mocks.executionLeasesOf,
}));
vi.mock("../../src/app/takeover-reading.js", () => ({
  takeoverNotesIn: mocks.takeoverNotesIn,
}));
vi.mock("../../src/app/remote/waiting-parent.js", () => ({
  childTreeOf: mocks.childTreeOf,
}));
vi.mock("../../src/app/remote/settled-children.js", () => ({
  settledChildren: mocks.settledChildren,
}));
vi.mock("../../src/app/remote/child-registry.js", () => ({
  childRegistryOf: mocks.childRegistryOf,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("child-settling: withSettling", () => {
  it("forwards auditLog, childLossesOnly, and takeoverNotesIn (with empty workflows too)", async () => {
    const trees = {};
    const auditLog = { marker: "audit" };
    const clock = { now: () => new Date(0), sleep: vi.fn() };
    const infrastructure = {
      childQueue: {},
      executionLeases: {},
      executionTrees: trees,
      outboundCalls: {},
      clock,
      checkpointer: { serde: {} },
      executionHistory: {},
    };
    const wrapped = withSettling(
      asFixture<{ readonly remoteChildren: Omit<RemoteChildren, "isIdle"> }>({
        remoteChildren: {},
      }),
      asFixture<ChildSettlingParts>({
        workflows: [],
        infrastructure,
        auditLog,
        log: { warn: vi.fn() },
        assembled: { compensationTimeout: 5000, executionRecordRetention: undefined },
      }),
    );

    await wrapped.remoteChildren.settled?.({
      tree: { tenantId: "acme", rootExecutionId: "root-1" },
      signal: new AbortController().signal,
    });

    expect(mocks.takeoverNotesIn).toHaveBeenCalledExactlyOnceWith(trees, undefined);
    expect(mocks.executionLeasesOf).toHaveBeenCalledExactlyOnceWith(
      infrastructure.executionLeases,
      clock,
      {
        events: auditLog,
        onLost: childLossesOnly,
        noteKey: "note",
      },
    );
  });

  it("delegates refusalOf, seenRefusalOf, and isAtRest to a memoized childTreeOf result", async () => {
    const refusal = { error: new Error("refused") };
    const seen = { error: new Error("seen") };
    const treeImpl = {
      refusalOf: vi.fn(() => Promise.resolve(refusal)),
      seenRefusalOf: vi.fn(() => Promise.resolve(seen)),
      isAtRest: vi.fn(() => Promise.resolve(true)),
    };
    mocks.childTreeOf.mockResolvedValueOnce(treeImpl);
    const wrapped = withSettling(
      asFixture<{ readonly remoteChildren: Omit<RemoteChildren, "isIdle"> }>({
        remoteChildren: {},
      }),
      asFixture<ChildSettlingParts>({
        workflows: [],
        infrastructure: {
          childQueue: {},
          executionLeases: {},
          executionTrees: {},
          outboundCalls: {},
          clock: { now: () => new Date(0), sleep: vi.fn() },
          checkpointer: { serde: {} },
          executionHistory: {},
        },
        log: { warn: vi.fn() },
        assembled: { compensationTimeout: 5000, executionRecordRetention: undefined },
      }),
    );
    const child = { tenantId: "acme", rootExecutionId: "root-1" };
    const row = asFixture<QueuedChildExecution>({ tenantId: "acme", executionId: "child-1" });

    expect(await wrapped.remoteChildren.tree?.refusalOf(child)).toBe(refusal);
    expect(await wrapped.remoteChildren.tree?.seenRefusalOf(child)).toBe(seen);
    expect(await wrapped.remoteChildren.tree?.isAtRest(row)).toBe(true);
    expect(mocks.childTreeOf).toHaveBeenCalledTimes(1);
    expect(treeImpl.refusalOf).toHaveBeenCalledExactlyOnceWith(child);
    expect(treeImpl.seenRefusalOf).toHaveBeenCalledExactlyOnceWith(child);
    expect(treeImpl.isAtRest).toHaveBeenCalledExactlyOnceWith(row);
  });
});
