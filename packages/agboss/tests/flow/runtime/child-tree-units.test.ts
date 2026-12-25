/**
 * #1859 — a waiting parent's looks at its child: offered to the live workers only while the tree goes on, given up only once
 * the tree refuses and nobody runs the child, and neither while the marks cannot be read.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionPausedError } from "../../../src/app/lease-stopped.js";
import {
  ChildOffers,
  type ChildTree,
  type ChildTreeRefusal,
} from "../../../src/flow/runtime/remote/child-tree.js";
import { remoteChildSignals } from "../../../src/flow/runtime/remote/remote-child-signals.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";

const rowIn = (status: ExecutionRecordStatus) =>
  ({ tenantId: "acme", rootExecutionId: "root-1", executionId: "child-1", status }) as never;
const RUNNING = rowIn(ExecutionRecordStatus.Running);
const PAUSED: ChildTreeRefusal = { error: new ExecutionPausedError({ message: "paused" }) };
const UNREAD: ChildTreeRefusal = { ...PAUSED, isUnread: true };

function treeOf(refusal?: ChildTreeRefusal) {
  return {
    seenRefusalOf: vi.fn<ChildTree["seenRefusalOf"]>(() => Promise.resolve(refusal)),
    refusalOf: vi.fn<ChildTree["refusalOf"]>(() => Promise.resolve(refusal)),
    isAtRest: vi.fn<ChildTree["isAtRest"]>(() => Promise.resolve(true)),
  };
}
const offersOf = () => vi.spyOn(remoteChildSignals, "running").mockReturnValue(undefined);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1859: ChildOffers", () => {
  it.each([
    ["no tree to ask", undefined],
    ["a tree without a mark", treeOf()],
  ])(
    "%s: a running child is offered at every look, the first as anew; a queued one is not",
    async (_what, tree) => {
      const running = offersOf();
      const offers = new ChildOffers(tree);
      await offers.look(rowIn(ExecutionRecordStatus.Queued));
      expect(running).not.toHaveBeenCalled();
      await offers.look(RUNNING);
      await offers.look(RUNNING);
      expect(running.mock.calls).toEqual([
        [RUNNING, true],
        [RUNNING, false],
      ]);
    },
  );

  it("a paused tree whose child is still at work: neither offered nor given up; at rest, the parent stops with the refusal", async () => {
    const running = offersOf();
    const tree = treeOf(PAUSED);
    tree.isAtRest.mockResolvedValueOnce(false);
    const offers = new ChildOffers(tree);
    await offers.look(RUNNING);
    expect(tree.isAtRest).toHaveBeenCalledWith(RUNNING);
    await expect(offers.look(RUNNING)).rejects.toBe(PAUSED.error);
    expect(running).not.toHaveBeenCalled();
  });

  it("marks that cannot be read: neither offered nor given up, and the child's lease is not asked for", async () => {
    const running = offersOf();
    const tree = treeOf(UNREAD);
    await new ChildOffers(tree).look(RUNNING);
    expect(tree.isAtRest).not.toHaveBeenCalled();
    expect(running).not.toHaveBeenCalled();
  });

  it.each([
    ["unpaused", undefined],
    ["no longer readable", UNREAD],
  ])(
    "%s while the child's lease was asked for: the parent goes on waiting",
    async (_what, still) => {
      const tree = treeOf(PAUSED);
      tree.refusalOf.mockResolvedValue(still);
      await expect(new ChildOffers(tree).look(RUNNING)).resolves.toBeUndefined();
    },
  );

  it("the first offer after an unpause is anew again", async () => {
    const running = offersOf();
    const tree = treeOf();
    const offers = new ChildOffers(tree);
    await offers.look(RUNNING);
    tree.seenRefusalOf.mockResolvedValueOnce(PAUSED);
    tree.isAtRest.mockResolvedValueOnce(false);
    await offers.look(RUNNING);
    await offers.look(RUNNING);
    expect(running.mock.calls.map(([, isAnew]) => isAnew)).toEqual([true, true]);
  });
});
