/** #1665 (ADR-0048): each move of a workflow goes where its tree is pinned; a tree nobody runs is ended, marked or held here. */
import { describe, expect, it, vi } from "vitest";
import type { BuiltApp } from "../../src/app/create-app.js";
import { LEFT_GRACE, LeftTrees } from "../../src/application/left-trees.js";
import { routedWorkflows } from "../../src/application/routed-workflows.js";
import type { InPlace, TreeProfiles } from "../../src/application/variant-routing.js";
import type { Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const RECORD = asFixture<Turn>({ tenantId: "acme", runId: "root-1", id: "turn-1" });
const PAUSE = asFixture<Parameters<BuiltApp["poll"]>[0]>({
  tenantId: "acme",
  rootExecutionId: "root-1",
});
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const { signal } = new AbortController();

function workflowOf(calls: unknown[], on: string, isCancelled = false) {
  const said =
    <T>(move: string, answer: T) =>
    (...call: unknown[]): Promise<T> => {
      calls.push([on, move, ...call]);
      return Promise.resolve(answer);
    };
  return asFixture<BuiltApp>({
    app: "the app",
    recover: said("recover", undefined),
    expire: said("expire", undefined),
    closeOrphan: said("closeOrphan", true),
    wakeAnswered: said("wakeAnswered", true),
    wakeParked: said("wakeParked", true),
    resend: said("resend", undefined),
    poll: said("poll", "polled"),
    endMarked: said("endMarked", isCancelled),
    lookAtLeft: said("lookAtLeft", "free"),
  });
}

/** The workflow routed: `left`: its trees are not moved here, else they are on the set. */
function rig(left?: { readonly isLive: boolean }, isCancelled = false) {
  const calls: unknown[] = [];
  let now = 0;
  const set = workflowOf(calls, "set");
  const asked = vi.fn();
  const onTree = async <T>(
    tree: { readonly tenantId: string; readonly rootExecutionId: string | null },
    _one: BuiltApp,
    work: (on: BuiltApp) => Promise<T>,
  ): Promise<InPlace<T>> => {
    asked(tree.tenantId, tree.rootExecutionId);
    return left === undefined
      ? { done: await work(set) }
      : { left: { what: "the build b", ...left } };
  };
  const run = vi.fn(() => Promise.resolve({ kind: "locked" as const }));
  const own = workflowOf(calls, "own", isCancelled);
  const trees: Pick<TreeProfiles, "onTree" | "run"> = { onTree, run };
  const [one] = routedWorkflows([own], trees, new LeftTrees({ now: () => new Date(now) }));
  if (one === undefined) throw new Error("one workflow");
  const at = (time: number) => {
    now = time;
  };
  return { calls, one, own, asked, run, at };
}

describe("a tree on a variant's set", () => {
  it("has every move made there, with all it was called with", async () => {
    const { calls, one, own, asked, run } = rig();
    const more = () => undefined;
    await one.recover(RECORD, signal);
    await one.expire(RECORD, signal);
    expect(await one.closeOrphan(RECORD)).toBe(true);
    expect(await one.wakeAnswered(RECORD)).toBe(true);
    expect(await one.wakeParked(RECORD)).toBe(true);
    await one.resend(PAUSE, signal);
    expect(await one.poll(PAUSE, signal, more)).toBe("polled");
    expect(calls).toEqual([
      ["set", "recover", RECORD, signal],
      ["set", "expire", RECORD, signal],
      ["set", "closeOrphan", RECORD],
      ["set", "wakeAnswered", RECORD],
      ["set", "wakeParked", RECORD],
      ["set", "resend", PAUSE, signal],
      ["set", "poll", PAUSE, signal, more],
    ]);
    expect(asked.mock.calls).toEqual(calls.map(() => Object.values(TREE)));
    expect(one.app).toBe("the app");
    const row = asFixture<Parameters<BuiltApp["runQueued"]>[0]>({ executionId: "root-1" });
    expect(await one.runQueued(row)).toEqual({ kind: "locked" });
    expect(run).toHaveBeenCalledExactlyOnceWith(row, own);
  });
});

describe("a tree left to another instance", () => {
  it("is not touched while one that may move it is alive", async () => {
    const { calls, one } = rig({ isLive: true });
    await one.recover(RECORD, signal);
    await one.expire(RECORD, signal);
    await one.resend(PAUSE, signal);
    expect(await one.poll(PAUSE, signal, () => undefined)).toBeUndefined();
    const marks = [one.closeOrphan(RECORD), one.wakeAnswered(RECORD), one.wakeParked(RECORD)];
    expect(await Promise.all(marks)).toEqual([false, false, false]);
    expect(calls).toEqual([]);
  });

  it("is marked here when nobody runs what it is pinned to", async () => {
    const { calls, one } = rig({ isLive: false });
    const marks = [one.closeOrphan(RECORD), one.wakeAnswered(RECORD), one.wakeParked(RECORD)];
    expect(await Promise.all(marks)).toEqual([true, true, true]);
    expect(calls).toEqual([
      ["own", "closeOrphan", RECORD],
      ["own", "wakeAnswered", RECORD],
      ["own", "wakeParked", RECORD],
    ]);
  });

  it("is ended here when it was cancelled, else looked at, and held once it waited for the grace", async () => {
    const cancelled = rig({ isLive: false }, true);
    await cancelled.one.recover(RECORD, signal);
    expect(cancelled.calls).toEqual([["own", "endMarked", RECORD]]);

    const { calls, one, at } = rig({ isLive: false });
    const looks = () => calls.filter((call) => (call as unknown[])[1] === "lookAtLeft");
    await one.recover(RECORD, signal);
    at(LEFT_GRACE - 1);
    await one.expire(RECORD, signal);
    at(LEFT_GRACE);
    await one.recover(RECORD, signal);
    expect(looks()).toEqual(
      [false, false, true].map((isDue) => ["own", "lookAtLeft", RECORD, "the build b", isDue]),
    );
  });

  it("begins its wait again once one that may move it was seen alive", async () => {
    const left = { isLive: false };
    const { calls, one, at } = rig(left);
    await one.recover(RECORD, signal);
    at(LEFT_GRACE - 10);
    await one.recover(RECORD, signal);
    left.isLive = true;
    await one.recover(RECORD, signal);
    left.isLive = false;
    at(LEFT_GRACE);
    await one.recover(RECORD, signal);
    expect(calls.at(-1)).toEqual(["own", "lookAtLeft", RECORD, "the build b", false]);
  });
});
