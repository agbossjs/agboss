/**
 * #1609: the roots of a thread as its controls look for them (`thread-roots.ts`): the store is asked once for those that are
 * not over, and a control of a workflow's thread keeps the workflow's own.
 */
import { describe, expect, it, vi } from "vitest";
import {
  isLiveRoot,
  liveRootsOf,
  openRootsOf,
  ownOpenRootsOf,
} from "../../src/app/thread-roots.js";

const THREAD = { tenantId: "acme", threadId: "t" };
const OPEN = [
  { runId: "r-1", status: "running", workflow: "w" },
  { runId: "r-2", status: "paused", workflow: "w" },
  { runId: "r-3", status: "queued", workflow: "w" },
  { runId: "r-4", status: "running", workflow: "other" },
] as const;

const rig = () => {
  const findOpenRootsByThread = vi.fn(() => Promise.resolve(OPEN as never));
  const turns = { findOpenRootsByThread };
  return { turns, deps: { turns, config: { name: "w" } } as never };
};
const runsOf = (roots: readonly { readonly runId: string }[]) => roots.map(({ runId }) => runId);

describe("#1609: the roots of a thread that are not over", () => {
  it("are every workflow's for the holds, the workflow's own for its controls, and live once they began", async () => {
    const { turns, deps } = rig();

    expect(runsOf(await openRootsOf(turns, THREAD))).toEqual(["r-1", "r-2", "r-3", "r-4"]);
    expect(runsOf(await ownOpenRootsOf(deps, THREAD))).toEqual(["r-1", "r-2", "r-3"]);
    expect(runsOf(await liveRootsOf(deps, THREAD))).toEqual(["r-1", "r-2"]);
    expect(turns.findOpenRootsByThread.mock.calls).toEqual([
      ["acme", "t"],
      ["acme", "t"],
      ["acme", "t"],
    ]);
  });

  it("is live while it runs or rests, not while it waits in the queue", () => {
    expect(OPEN.map(isLiveRoot)).toEqual([true, true, false, true]);
  });
});
