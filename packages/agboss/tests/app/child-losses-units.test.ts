/** #1850 — what a child's lost worker had under way: written down by the take after it, unknown until the step succeeds. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  effectsNowOf,
  lossAt,
  lossKept,
  lostEffectsOf,
  runLossKept,
  settleLoss,
  type LossParts,
} from "../../src/app/remote/child-losses.js";
import type { ChildEffects } from "../../src/app/remote/effects-under-way.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import type { ExecutionTreeValue } from "../../src/infrastructure/execution-tree.repository.js";

const childEffectsOf = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/remote/effects-under-way.js", () => ({ childEffectsOf }));
const withCallsTold = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/compensation/calls-told.js", () => ({ withCallsTold }));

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
  withCallsTold
    .mockReset()
    .mockImplementation((_deps: unknown, _tree: unknown, list: unknown) => Promise.resolve(list));
});

describe("#1850: the losses of a queued child", () => {
  it("no worker was lost: a step under way is no unknown effect", async () => {
    childEffectsOf.mockResolvedValue(at(["pay"]));
    expect(await setup().names()).toEqual([]);
  });

  it("nothing undoable was under way: no loss is kept", async () => {
    const { names, parts, trees } = setup();
    const saveSpy = vi.spyOn(trees, "saveIfAbsentInTree");
    childEffectsOf.mockResolvedValue(at([]));
    await lossKept(parts, ROW, false);
    expect(saveSpy).not.toHaveBeenCalled();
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

  it("effectsNowOf passes queued execution ids, falls back on queue error, handles unreadable checkpoints, and caps at 50", async () => {
    const { trees } = setup();
    const findAll = vi
      .fn()
      .mockResolvedValueOnce([{ executionId: "q-1" }, { executionId: "q-2" }])
      .mockRejectedValueOnce(new Error("queue down"))
      .mockResolvedValueOnce([]);
    const parts: LossParts = {
      trees,
      queue: { findAllByTenantIdAndRootExecutionId: findAll },
      registry: { depsOf: () => undefined },
      serde: {},
    } as never;

    childEffectsOf.mockResolvedValueOnce(
      at(Array.from({ length: 51 }, (_, n) => `pay-${String(n)}`)),
    );
    const capped = await effectsNowOf(parts, ROW);
    expect(capped).toHaveLength(50);
    expect(childEffectsOf.mock.calls[0]?.[2]).toEqual(new Set(["q-1", "q-2"]));

    childEffectsOf.mockResolvedValueOnce(at(["pay"]));
    expect(await effectsNowOf(parts, ROW)).toEqual([{ name: "pay", executionId: "child-1" }]);
    expect(childEffectsOf.mock.calls[1]?.[2]).toEqual(new Set());

    childEffectsOf.mockResolvedValueOnce(undefined);
    expect(await effectsNowOf(parts, ROW)).toEqual([]);
  });

  it("lossKept with isUnreadable=true skips childEffectsOf and records an unreadable loss", async () => {
    const { names, parts, trees } = setup();
    await lossKept(parts, ROW, true);
    expect(childEffectsOf).not.toHaveBeenCalled();
    expect(
      await trees.findByIdInTree(
        { tenantId: "acme", rootExecutionId: "root-1" },
        "@agboss/child-lost:child-1/0",
      ),
    ).toBe(true);
    childEffectsOf.mockResolvedValue(at([]));
    expect(await names()).toEqual(["paying-workflow"]);
  });

  it("lossKept passes outboundCalls and empty list when found is undefined, and keeps step/hasCalled metadata faithfully", async () => {
    const { trees } = setup();
    const outboundCalls = {
      findAllByTenantIdAndRootExecutionId: vi.fn(() =>
        Promise.resolve([{ status: OutboundCallStatus.Pending }]),
      ),
    };
    const parts: LossParts = {
      trees,
      queue: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
      registry: { depsOf: () => ({ compensation: { outboundCalls } }) },
      serde: {},
    } as never;

    childEffectsOf.mockResolvedValueOnce(undefined);
    await lossKept(parts, ROW, false);
    expect(withCallsTold).toHaveBeenCalledWith(
      { outboundCalls },
      { tenantId: "acme", rootExecutionId: "root-1" },
      [],
    );

    const exact50 = Array.from({ length: 50 }, (_, n) => ({
      place: `p-${String(n)}`,
      ...(n === 0 ? { hasCalled: true as const } : {}),
      effect: {
        name: `pay-${String(n)}`,
        executionId: "child-1",
        ...(n === 0 ? { step: "s-0" } : {}),
      },
    }));
    await runLossKept(
      trees,
      { tenantId: "acme", rootExecutionId: "root-1", executionId: "child-2", workflow: "wf" },
      { underWay: exact50, succeeded: new Set() },
    );
    const stored = (await trees.findByIdInTree(
      { tenantId: "acme", rootExecutionId: "root-1" },
      "@agboss/child-lost:child-2/0",
    )) as readonly Record<string, unknown>[];
    expect(stored).toHaveLength(50);
    expect(stored[0]).toEqual({
      place: "p-0",
      name: "pay-0",
      executionId: "child-1",
      hasCalled: true,
      step: "s-0",
    });
    expect(stored[1]).toEqual({
      place: "p-1",
      name: "pay-1",
      executionId: "child-1",
    });
    expect(stored[1]).not.toHaveProperty("hasCalled");
    expect(stored[1]).not.toHaveProperty("step");
  });

  it("validates stored loss step shapes strictly (rejecting null, non-objects, and missing string fields)", async () => {
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };
    const badEntries: readonly ExecutionTreeValue[] = [
      null,
      "not-an-object",
      { name: "pay", executionId: "child-1" },
      { place: "p", executionId: "child-1" },
      { place: "p", name: "pay" },
    ];
    for (const [index, bad] of badEntries.entries()) {
      const { names, trees } = setup();
      await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-1/0", [bad]);
      childEffectsOf.mockResolvedValue(at([]));
      expect(await names(), `case ${String(index)}`).toEqual(["paying-workflow"]);
    }

    const { trees } = setup();
    await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-1/0", [
      { place: "p-1", name: "pay", executionId: "child-1", hasCalled: true, step: "s-1" },
      { place: "p-2", name: "book", executionId: "child-1", hasCalled: false, step: 42 },
    ]);
    expect(await lossAt(trees, tree, "child-1", "p-1")).toEqual({ run: 1, isToldByCalls: true });
    expect(await lossAt(trees, tree, "child-1", "p-2")).toEqual({ run: 1, isToldByCalls: false });
    expect(await lossAt(trees, tree, "child-1", "p-missing")).toBeUndefined();
    await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-unreadable/0", true);
    expect(await lossAt(trees, tree, "child-unreadable", "p-1")).toEqual({
      run: 1,
      isToldByCalls: false,
    });
    const parts: LossParts = {
      trees,
      queue: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
      registry: { depsOf: () => undefined },
      serde: {},
    } as never;
    childEffectsOf.mockResolvedValue(at([]));
    expect(await lostEffectsOf(parts, ROW)).toEqual([
      { name: "pay", executionId: "child-1", step: "s-1", run: 1 },
      { name: "book", executionId: "child-1", run: 1 },
    ]);
  });

  it("settleLoss writes true under @agboss/loss-settled:<place>/<run> and only settles that place and run", async () => {
    const { trees } = setup();
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };
    await settleLoss(trees, tree, "p-1", 1);
    expect(await trees.findByIdInTree(tree, "@agboss/loss-settled:p-1/1")).toBe(true);
    expect(await trees.findByIdInTree(tree, "@agboss/loss-settled:p-1/2")).toBeUndefined();
    expect(await trees.findByIdInTree(tree, "@agboss/loss-settled:p-2/1")).toBeUndefined();

    await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-1/0", [
      { place: "p-1", name: "pay", executionId: "child-1" },
    ]);
    await trees.saveIfAbsentInTree(tree, "@agboss/child-lost:child-1/1", [
      { place: "p-2", name: "book", executionId: "child-1" },
    ]);
    const parts: LossParts = {
      trees,
      queue: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
      registry: { depsOf: () => undefined },
      serde: {},
    } as never;
    childEffectsOf.mockResolvedValue(at([]));
    expect((await lostEffectsOf(parts, ROW)).map((e) => e.name)).toEqual(["book"]);
  });
});
