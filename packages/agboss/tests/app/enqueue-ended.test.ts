/** #1689: what the caller of `app.enqueue` is told when a store refuses a write of a root the queue already accepted. */
import { describe, expect, it, vi } from "vitest";
import { refusalOfAccepted } from "../../src/app/enqueue-ended.js";
import { threadAfterRow } from "../../src/app/enqueue-recorded.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { changedNothing, leftByChange } from "../../src/core/made-change.js";
import { erasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { asFixture } from "../helpers/as-fixture.js";

const root = { tenantId: "acme", executionId: "root-1", threadId: "thread-1" };
const refused = erasedWriteOf({ tenantId: "acme", rootExecutionId: "root-1" }, "appendIfRunAbsent");
const told = (look: () => Promise<TreeGone | undefined>, error: unknown = refused) =>
  refusalOfAccepted({ treeGoneOf: look }, root, error);

describe("#1689 the refusal of an accepted root", () => {
  it("a tree that was erased stays the refusal it is", async () => {
    expect(await told(() => Promise.resolve(TreeGone.Erased))).toBe(refused);
  });

  const FACTS = { executionId: "root-1", threadId: "thread-1", wasAccepted: true };

  it.each([TreeGone.Collected, TreeGone.Collecting])(
    "a tree that is %s: the root was accepted and has ended",
    async (gone) => {
      const refusal = await told(() => Promise.resolve(gone));

      expect(refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
      expect(refusal).toMatchObject({ details: FACTS, cause: refused });
      expect((refusal as Error).message).toContain("was accepted and its execution has ended");
    },
  );

  const away = new Error("the store is away");
  it.each([
    ["has no mark any more", () => Promise.resolve(undefined), refused],
    ["cannot be looked at", () => Promise.reject(away), away],
  ])("a tree that %s: the outcome is unknown, never erased or ended", async (_, look, cause) => {
    const refusal = await told(look);

    expect(refusal).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(refusal).toMatchObject({
      store: "ExecutionLeaseRepository",
      operation: "treeGoneOf",
      details: { wasAccepted: true },
      cause,
    });
    expect((refusal as Error).message).toContain("what became of it is unknown");
  });

  it.each([TreeGone.Collected, TreeGone.Collecting, TreeGone.Erased, undefined])(
    "a tree that is %s: nobody is told that nothing was changed (#1615)",
    async (gone) => {
      const refusal = await told(
        () => Promise.resolve(gone),
        erasedWriteOf({ tenantId: "acme", rootExecutionId: "root-1" }, "appendIfRunAbsent"),
      );

      expect([leftByChange(refusal), changedNothing(refusal)]).toEqual([true, false]);
    },
  );

  it("any other error is given back, and no tree is asked about", async () => {
    const other = new Error("the store blinked");
    expect(await told(() => Promise.reject(new Error("asked")), other)).toBe(other);
  });
});

describe("#1689 the log beside a refused thread of an accepted root", () => {
  type Args = Parameters<typeof threadAfterRow>;
  const refusedWith = async (failure: Error, gone?: TreeGone) => {
    const warn = vi.fn();
    const parts = asFixture<Args[0]>({
      deps: {
        config: { name: "w" },
        turns: { createThread: () => Promise.reject(failure) },
        log: { warn },
      },
      treeGoneOf: () => Promise.resolve(gone),
    });
    const refusal = await threadAfterRow(parts, asFixture<Args[1]>({ ...root, row: root })).catch(
      (error: unknown) => error,
    );
    return { refusal, warn, codes: warn.mock.calls.map(([code]) => code as string) };
  };

  it("says that the root will run after a write that failed, a lost answer of the store included", async () => {
    const lost = new StoreError.OutcomeUnknown({
      ...{ message: "no answer", store: "ExecutionRecordRepository", operation: "createThread" },
      source: StoreOutcomeSource.Framework,
    });
    for (const failure of [new Error("the store blinked"), lost]) {
      const result = await refusedWith(failure);
      expect(result.refusal).toBe(failure);
      expect(result.warn).toHaveBeenCalledWith(
        "root-queue.enqueue-refused-queued",
        `root root-1 is queued and will run, its enqueue is refused: ${String(failure)} — a retry under its key is answered it`,
        { executionId: "root-1", tenantId: "acme" },
      );
    }
  });

  it("does not say that the root will run when its end is known, or known by nobody", async () => {
    const unknown = await refusedWith(refused);
    expect(unknown.refusal).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(unknown.codes).toEqual([]);
    const ended = await refusedWith(refused, TreeGone.Collected);
    expect(ended.refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(ended.codes).toEqual([]);
  });
});
