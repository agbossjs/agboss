/** #1850 — a root reached its finish and its tree ended without it: what only that finish committed is open again. */
import { describe, expect, it, vi } from "vitest";
import { withoutFinish } from "../../src/app/compensation/finish-reversed.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../src/flow/compensation.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { ComponentKind, type ComponentRecord } from "../../src/flow/runtime/records.js";
import type { Turn } from "../../src/turns/index.js";

const { Open, Committed, Closed } = CompensationEntryStatus;
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

const PAY: ComponentRecord = {
  ...{ kind: ComponentKind.Action, name: "pay-action" },
  ...{ promptHash: undefined, schemaHash: undefined },
};

const entryOf = (
  key: string,
  status: CompensationEntryStatus,
  committer?: string,
): CompensationEntry => ({
  ...{ key, status, executionId: "root-1", sequence: 1, action: "pay-action", input: {} },
  compensated: {
    ...{ component: PAY, nodeId: "pay-action", visitNumber: 1, idempotencyKey: key },
    ...{ callId: undefined, itemIndex: undefined, copyNumber: 0 },
    ...{ toolLoopIteration: undefined, validationAttempts: 1 },
  },
  compensator: "refund-action",
  ...(committer === undefined ? {} : { committer }),
});

function depsOf(status?: Turn["status"]) {
  const registry = new CompensationRegistry();
  const findByTenantIdAndRunId = vi.fn(() =>
    Promise.resolve(status === undefined ? undefined : ({ status } as Turn)),
  );
  const deps = { compensation: { registry }, turns: { findByTenantIdAndRunId } };
  return { registry, findByTenantIdAndRunId, deps: deps as never };
}

const statusesIn = (entries: readonly CompensationEntry[]) =>
  entries.map(({ key, status }) => [key, status]);

describe("#1850: a tree that ends without the finish its root reached", () => {
  const ENTRIES = [
    entryOf("by-finish", Committed),
    entryOf("by-its-committer", Committed, "capture-action"),
    entryOf("undone", Closed),
  ];

  it("what the finish committed is open again, here and in memory; a committer\x27s commit and an undo stand", async () => {
    const { registry, findByTenantIdAndRunId, deps } = depsOf("running");
    registry.write(TREE, ENTRIES);

    const found = await withoutFinish(deps, TREE, ENTRIES);

    const expected = [
      ["by-finish", Open],
      ["by-its-committer", Committed],
      ["undone", Closed],
    ];
    expect(statusesIn(found)).toEqual(expected);
    expect(statusesIn(registry.entriesOf(TREE, () => true))).toEqual(expected);
    expect(findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "root-1");
  });

  it("an entry only the memory holds is opened too, and no seal of an earlier undo takes it for a late one", async () => {
    const { registry, deps } = depsOf();
    const late = vi.fn();
    registry.seal(TREE, () => true, late);
    registry.write(TREE, [entryOf("by-finish", Committed)]);

    expect(await withoutFinish(deps, TREE, [])).toEqual([]);

    expect(statusesIn(registry.entriesOf(TREE, () => true))).toEqual([["by-finish", Open]]);
    expect(late).not.toHaveBeenCalled();
  });

  it("the answer is recorded, though its write was reported as failed: nothing is opened", async () => {
    const { registry, deps } = depsOf("answered");
    registry.write(TREE, ENTRIES);

    expect(await withoutFinish(deps, TREE, ENTRIES)).toBe(ENTRIES);
    expect(registry.entriesOf(TREE, () => true)).toEqual(ENTRIES);
  });

  it("a record that cannot be read ends the undo before it starts: nothing is opened on a guess", async () => {
    const { registry, findByTenantIdAndRunId, deps } = depsOf();
    findByTenantIdAndRunId.mockRejectedValue(new Error("the store is away"));
    registry.write(TREE, ENTRIES);

    await expect(withoutFinish(deps, TREE, ENTRIES)).rejects.toThrow("the store is away");
    expect(registry.entriesOf(TREE, () => true)).toEqual(ENTRIES);
  });

  it("no finish was reached: the record is not read", async () => {
    const { findByTenantIdAndRunId, deps } = depsOf("running");
    const open = [entryOf("open", Open), entryOf("by-its-committer", Committed, "capture-action")];

    expect(await withoutFinish(deps, TREE, open)).toBe(open);
    expect(findByTenantIdAndRunId).not.toHaveBeenCalled();
  });
});
