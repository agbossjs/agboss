/**
 * #333, #1571: whether a forwarded answer is for what a child waits at now (`answersThread`), and whether anything
 * waits there at all (`isWaitingAt`), over scripted threads: a pause is matched by its id, a child of the child by what
 * its own thread waits at, never by LangGraph's interrupt id, which the floor gives to every interrupt of a task.
 */
import { describe, expect, it, vi } from "vitest";
import {
  answersThread,
  hasCutShort,
  hasTreeCutShort,
  isWaitingAt,
  resumeMapOf,
  type OpenInterrupt,
} from "../../../src/flow/runtime/answered-interrupts.js";
import type { ExecutionGraph } from "../../../src/flow/runtime/build.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../../src/infrastructure/pause-record.js";
import { MID, pauseOf, withSeenNow } from "../../../src/testing/contracts/paused-execution-data.js";
import { MemorySaver } from "../../../src/langchain-adapter/checkpoints.js";
import { asFixture } from "../../helpers/as-fixture.js";

const CONFIG = { configurable: { tenant_id: "default" } };
/** The one id LangGraph 1.4 gives to every interrupt of a task. */
const ID = "same-id";

const pause = (pauseId: string, id: string | undefined = ID): OpenInterrupt => ({
  id,
  value: { pauseId },
});
const childAt = (thread: string, node = "child"): OpenInterrupt => ({
  id: ID,
  value: { waitingForChild: { thread, node, isRecursive: false } },
});

/** A graph whose threads wait at what `threads` says; its node `child` runs the same graph. */
function graphOf(threads: Readonly<Record<string, readonly OpenInterrupt[]>>): ExecutionGraph {
  const graph = {
    checkpointer: new MemorySaver(),
    getState: ({ configurable }: { configurable: { thread_id: string } }) =>
      Promise.resolve({
        values: {},
        tasks: (threads[configurable.thread_id] ?? []).map((interrupt, index) => ({
          id: `task-${String(index)}`,
          interrupts: [interrupt],
        })),
      }),
    getSubgraphsAsync: async function* () {
      yield await Promise.resolve(["child", graph]);
    },
  };
  return asFixture<ExecutionGraph>(graph);
}

describe("an answer is for the pause it names", () => {
  it("the pause that waits; not an earlier one of the same interrupt id, nor under another id", async () => {
    const graph = graphOf({ t: [pause("p-2")] });

    expect(await answersThread(graph, CONFIG, "t", { [ID]: "p-2" })).toBe(true);
    expect(await answersThread(graph, CONFIG, "t", { [ID]: "p-1" })).toBe(false);
    expect(await answersThread(graph, CONFIG, "t", { other: "p-2" })).toBe(false);
    expect(await answersThread(graph, CONFIG, "t", {})).toBe(false);
  });

  it("a reassigned pause by any id of its chain, at any depth; never another pause of the tree", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    await pauses.findOrCreateByStepKey(pauseOf("p-0", "run-1:s:1:a"));
    await pauses.findOrCreateByStepKey(pauseOf("p-1", "run-1:s:1:b"));
    for (const [from, to] of [
      ["p-1", "p-2"],
      ["p-2", "p-3"],
    ] as const)
      await pauses.reassignByTenantIdAndPauseId(
        "default",
        from,
        await withSeenNow(pauses, from, { pauseId: to, assignees: [to] }),
        MID,
        NO_RECIPIENTS,
      );
    const ids = ["p-1", "p-2", "p-3"];

    for (const carried of ids) {
      const graph = graphOf({ top: [childAt("low")], low: [pause(carried)] });
      const answered = (pauseId: string, records?: InMemoryPausedExecutionRepository) =>
        answersThread(graph, CONFIG, "top", { [ID]: JSON.stringify({ [ID]: pauseId }) }, records);
      for (const given of ids) {
        expect(await answered(given, pauses)).toBe(true);
        expect(await answered(given)).toBe(given === carried);
      }
      for (const other of ["p-0", "no-such-pause"])
        expect(await answered(other, pauses)).toBe(false);
    }
    // two ids no record has are not one pause
    const unknown = graphOf({ t: [pause("gone-1")] });
    expect(await answersThread(unknown, CONFIG, "t", { [ID]: "gone-2" }, pauses)).toBe(false);
  });

  it("any one of several pauses; an interrupt with no id is answered by nothing", async () => {
    const graph = graphOf({
      t: [pause("p-1", "i-1"), pause("p-2", "i-2")],
      u: [{ value: { pauseId: "p-1" } }],
    });

    expect(await answersThread(graph, CONFIG, "t", { "i-2": "p-2" })).toBe(true);
    expect(await answersThread(graph, CONFIG, "u", { undefined: "p-1" })).toBe(false);
  });

  it("below a waiting marker: what the child's own thread waits at, at any depth", async () => {
    const graph = graphOf({ top: [childAt("mid")], mid: [childAt("low")], low: [pause("p-2")] });
    const mapOf = (pauseId: string) => ({
      [ID]: JSON.stringify({ [ID]: JSON.stringify({ [ID]: pauseId }) }),
    });

    expect(await answersThread(graph, CONFIG, "top", mapOf("p-2"))).toBe(true);
    expect(await answersThread(graph, CONFIG, "top", mapOf("p-1"))).toBe(false);
  });

  it("a child that waits at nothing took the answer already: its parent is given it, to go on", async () => {
    const graph = graphOf({ top: [childAt("mid")], mid: [childAt("low")], low: [] });

    expect(await answersThread(graph, CONFIG, "top", { [ID]: "{}" })).toBe(true);
  });

  it("a child whose graph this workflow no longer has is given its answer, not judged", async () => {
    const graph = graphOf({ top: [childAt("mid", "gone")], mid: [pause("p-2")] });

    expect(await answersThread(graph, CONFIG, "top", { [ID]: "{}" })).toBe(true);
  });
});

describe("what waits", () => {
  it("a pause, and a child that waits at one at any depth; not a child cut short, nor no interrupt", async () => {
    const graph = graphOf({ mid: [childAt("low")], low: [pause("p-1")], cut: [childAt("ended")] });

    expect(await isWaitingAt(graph, CONFIG, [])).toBe(false);
    expect(await isWaitingAt(graph, CONFIG, [pause("p-1")])).toBe(true);
    expect(await isWaitingAt(graph, CONFIG, [childAt("mid")])).toBe(true);
    expect(await isWaitingAt(graph, CONFIG, [childAt("cut")])).toBe(false);
    expect(await isWaitingAt(graph, CONFIG, [childAt("cut"), childAt("mid")])).toBe(true);
    expect(await isWaitingAt(graph, CONFIG, [childAt("mid", "gone")])).toBe(true);
  });
});

describe("what was cut short", () => {
  it("a child that waits at nothing, at any depth, also beside one that waits; not a pause, nor a child that is gone", async () => {
    const graph = graphOf({
      waits: [pause("p-1")],
      cut: [],
      mixed: [childAt("waits"), childAt("cut")],
    });

    expect(await hasCutShort(graph, CONFIG, [])).toBe(false);
    expect(await hasCutShort(graph, CONFIG, [pause("p-1"), childAt("waits")])).toBe(false);
    expect(await hasCutShort(graph, CONFIG, [childAt("cut", "gone")])).toBe(false);
    expect(await hasCutShort(graph, CONFIG, [childAt("waits"), childAt("cut")])).toBe(true);
    expect(await hasCutShort(graph, CONFIG, [childAt("mixed")])).toBe(true);
  });

  it("a child on any instance that waits at nothing; not what is below one that waits", async () => {
    const graph = graphOf({ cut: [], mixed: [childAt("cut"), pause("p-1")] });
    const remoteAt = (thread: string): OpenInterrupt => ({
      id: ID,
      value: { waitingForChild: { thread, node: "child", isRecursive: false, remote: true } },
    });

    expect(await hasCutShort(graph, CONFIG, [remoteAt("cut")])).toBe(true);
    expect(await hasCutShort(graph, CONFIG, [remoteAt("mixed")])).toBe(false);
  });
});

describe("a forwarded resume map", () => {
  it("is the texts of its JSON object, and empty for anything else, and names itself when JSON is invalid", () => {
    expect(resumeMapOf('{"a":"1","b":2}')).toEqual({ a: "1" });
    for (const other of [undefined, 1, "null", "1", '"abc"'])
      expect(resumeMapOf(other)).toEqual({});
    expect(() => resumeMapOf("{bad")).toThrow("forwarded resume map");
  });

  it("ignores non-string pauseIds without querying pause history and treats non-object/null interrupt values as unowned", async () => {
    const pauses = new InMemoryPausedExecutionRepository();
    const find = vi.spyOn(pauses, "findByTenantIdAndPauseId");
    const graph = graphOf({
      nonStr: [{ id: ID, value: { pauseId: 123 } }],
      nullVal: [{ id: ID, value: null }],
      strVal: [{ id: ID, value: "not-an-object" }],
    });

    expect(await answersThread(graph, CONFIG, "nonStr", { [ID]: "p-1" }, pauses)).toBe(false);
    expect(find).not.toHaveBeenCalled();
    expect(await answersThread(graph, CONFIG, "nullVal", { [ID]: "p-1" })).toBe(true);
    expect(await answersThread(graph, CONFIG, "strVal", { [ID]: "p-1" })).toBe(true);
  });

  it("in a whole tree at rest, from its root's own thread: below a child on any instance too", async () => {
    const remoteMixed: OpenInterrupt = {
      id: ID,
      value: {
        waitingForChild: { thread: "mixed", node: "child", isRecursive: false, remote: true },
      },
    };
    const graph = graphOf({
      cut: [],
      waits: [pause("p-1")],
      mixed: [childAt("cut"), pause("p-1")],
      deep: [childAt("over")],
      over: [remoteMixed],
      root: [childAt("waits"), pause("p-2")],
    });
    const isCutShort = (runId: string) => hasTreeCutShort(graph, { runId, tenantId: "default" });

    expect(await isCutShort("root")).toBe(false);
    expect(await isCutShort("over")).toBe(true);
    expect(await isCutShort("deep")).toBe(true);
  });
});
