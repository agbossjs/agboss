/** #1850 — what a child's lost worker had under way: written down by the take after it, unknown until the step succeeds. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lossKept, lostEffectsOf, type LossParts } from "../../src/app/remote/child-losses.js";
import type { ChildEffects } from "../../src/app/remote/effects-under-way.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";

const childEffectsOf = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/remote/effects-under-way.js", () => ({ childEffectsOf }));

const ROW = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  workflow: "paying-workflow",
} as never;

/** A checkpoint with these steps under way, and these ones ended well. */
const at = (underWay: readonly string[], succeeded: readonly string[] = []): ChildEffects => ({
  underWay: underWay.map((name) => ({
    ...{ place: `place-${name}`, effect: { name, executionId: "child-1" } },
  })),
  succeeded: new Set(succeeded.map((name) => `place-${name}`)),
});

function setup() {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const queue = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) };
  const parts: LossParts = {
    trees,
    queue,
    registry: { depsOf: () => undefined },
    serde: {},
  } as never;
  const names = async () => (await lostEffectsOf(parts, ROW)).map((effect) => effect.name);
  return { names, parts, trees };
}

beforeEach(() => {
  childEffectsOf.mockReset();
});

describe("#1850: the losses of a queued child", () => {
  it("no worker was lost: a step under way is no unknown effect", async () => {
    childEffectsOf.mockResolvedValue(at(["pay"]));
    expect(await setup().names()).toEqual([]);
  });

  it("nothing undoable was under way: no loss is kept", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at([]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["pay"]));
    expect(await names()).toEqual([]);
  });

  it("not run again: unknown; a step that began after the loss is not", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["pay", "book"]));
    expect(await names()).toEqual(["pay"]);
  });

  it("run again and succeeded: its outcome is known", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["book"], ["pay"]));
    expect(await names()).toEqual([]);
  });

  it("run again without a success: the first attempt stays unknown, though the step is no longer open", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["book"]));
    expect(await names()).toEqual(["pay"]);
  });

  it("two workers lost: what either had under way counts, once", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["pay", "book"]));
    await lossKept(parts, ROW, false);
    expect(await names()).toEqual(["pay", "book"]);
  });

  it("not readable at one loss: the child is named by its workflow, beside the steps of the other", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(undefined);
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    expect(await names()).toEqual(["paying-workflow", "pay"]);
  });

  it("not readable at the end: the steps the loss named", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(["pay"]));
    await lossKept(parts, ROW, false);
    childEffectsOf.mockResolvedValue(undefined);
    expect(await names()).toEqual(["pay"]);
  });

  it("more steps than a loss names: the child is named by its workflow", async () => {
    const { names, parts } = setup();
    childEffectsOf.mockResolvedValue(at(Array.from({ length: 51 }, (_, n) => `pay-${String(n)}`)));
    await lossKept(parts, ROW, false);
    expect(await names()).toEqual(["paying-workflow"]);
  });

  it("a step of a loss that names no place: the child is named by its workflow, nothing is left out", async () => {
    const { names, trees } = setup();
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };
    await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-1/0", [{ name: "pay" }]);
    childEffectsOf.mockResolvedValue(at([]));
    expect(await names()).toEqual(["paying-workflow"]);
  });
});
