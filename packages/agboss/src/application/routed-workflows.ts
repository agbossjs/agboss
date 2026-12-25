import type { BuiltApp } from "../app/create-app.js";
import type { Turn } from "../turns/index.js";
import type { LeftTrees } from "./left-trees.js";
import type { TreeProfiles } from "./variant-routing.js";

/**
 * The workflows of an instance with their variants' trees moved where they are pinned (#1665, ADR-0048). A tree that is not this
 * instance's is left; when the build or the profile it needs is run by nobody, and it has work, it is held with that reason.
 */

type Moves = Pick<TreeProfiles, "onTree" | "run">;

const treeOfRecord = ({ tenantId, runId }: Pick<Turn, "tenantId" | "runId">) => ({
  tenantId,
  rootExecutionId: runId,
});

/** The moves that go on with a tree: left, a tree nobody runs is ended if it was cancelled, and held once it waited long enough. */
function goingOn(
  one: BuiltApp,
  trees: Moves,
  leftTrees: LeftTrees,
): Pick<BuiltApp, "recover" | "expire"> {
  const moved = async (record: Turn, work: (on: BuiltApp) => Promise<void>): Promise<void> => {
    const at = await trees.onTree(treeOfRecord(record), one, work);
    if ("done" in at) return;
    if (at.left.isLive) {
      leftTrees.forget(record);
      return;
    }
    if (await one.endMarked(record)) return;
    await leftTrees.looked(record, (isDue) => one.lookAtLeft(record, at.left.what, isDue));
  };
  return {
    recover: (record, signal) => moved(record, (on) => on.recover(record, signal)),
    expire: (record, ...rest) => moved(record, (on) => on.expire(record, ...rest)),
  };
}

/** The moves that only say what a root is — orphaned, answered, unpaused —: made here too when nobody runs what it is pinned to. */
function marking(
  one: BuiltApp,
  trees: Moves,
): Pick<BuiltApp, "closeOrphan" | "wakeAnswered" | "wakeParked"> {
  const marked = async (
    record: Turn,
    work: (on: BuiltApp) => Promise<boolean>,
  ): Promise<boolean> => {
    const at = await trees.onTree(treeOfRecord(record), one, work);
    if ("done" in at) return at.done;
    return at.left.isLive ? false : work(one);
  };
  return {
    closeOrphan: (record) => marked(record, (on) => on.closeOrphan(record)),
    wakeAnswered: (record) => marked(record, (on) => on.wakeAnswered(record)),
    wakeParked: (record) => marked(record, (on) => on.wakeParked(record)),
  };
}

export const routedWorkflows = (
  workflows: readonly BuiltApp[],
  trees: Moves,
  leftTrees: LeftTrees,
): readonly BuiltApp[] =>
  workflows.map((one) => ({
    ...one,
    ...goingOn(one, trees, leftTrees),
    ...marking(one, trees),
    runQueued: (row) => trees.run(row, one),
    resend: async (pause, ...rest) => {
      await trees.onTree(pause, one, (on) => on.resend(pause, ...rest));
    },
    // a tree left to another instance is no refusal of this build: the pause goes on being due
    poll: async (pause, ...rest) => {
      const at = await trees.onTree(pause, one, (on) => on.poll(pause, ...rest));
      return "done" in at ? at.done : undefined;
    },
  }));
