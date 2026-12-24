/** #1689: what the caller of `app.enqueue` is told when a store refuses a write of a root the queue already accepted. */
import { describe, expect, it } from "vitest";
import { refusalOfAccepted } from "../../src/app/enqueue-ended.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { erasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";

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
    expect(refusal).toMatchObject({ details: { wasAccepted: true }, cause });
    expect((refusal as Error).message).toContain("what became of it is unknown");
  });

  it("any other error is given back, and no tree is asked about", async () => {
    const other = new Error("the store blinked");
    expect(await told(() => Promise.reject(new Error("asked")), other)).toBe(other);
  });
});
