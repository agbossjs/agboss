/**
 * #1553 AC3 — what the runtime rests on, through the adapter, on whichever band is installed (the
 * nightly runs it on the floor and the ceiling): a graph interrupted and resumed by `Command`, its
 * checkpoints and pending writes read back, a `Send` fan-out, the checkpoint helpers, and a saver a
 * store builds on `@agboss/core/stores` driving a real graph.
 */
import { describe, expect, it } from "vitest";
import {
  Annotation,
  Command,
  END,
  GraphInterrupt,
  MemorySaver,
  Send,
  START,
  StateGraph,
  copyCheckpoint,
  emptyCheckpoint,
  interrupt,
  isGraphInterrupt,
  type RunnableConfig,
} from "../../src/langchain-adapter/index.js";
import {
  BaseCheckpointSaver,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from "../../src/stores/index.js";

const State = Annotation.Root({
  log: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
});

/** draft → approve (asks, resumes with the answer) → done. */
function approvalGraph(checkpointer: BaseCheckpointSaver) {
  return new StateGraph(State)
    .addNode("draft", () => ({ log: ["drafted"] }))
    .addNode("approve", () => ({ log: [`approved:${String(interrupt({ ask: "ship it?" }))}`] }))
    .addNode("done", () => ({ log: ["done"] }))
    .addEdge(START, "draft")
    .addEdge("draft", "approve")
    .addEdge("approve", "done")
    .addEdge("done", END)
    .compile({ checkpointer });
}

/** A store's saver as `@agboss/core/stores` lets one be written: every call recorded, kept in memory. */
class RecordingSaver extends BaseCheckpointSaver {
  readonly calls: string[] = [];
  readonly newVersions: ChannelVersions[] = [];
  private readonly memory = new MemorySaver();

  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    this.calls.push("getTuple");
    return this.memory.getTuple(config);
  }

  override async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    this.calls.push("list");
    yield* this.memory.list(config, options);
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    this.calls.push("put");
    this.newVersions.push(newVersions);
    // MemorySaver keeps every channel's value, so it takes no versions
    return this.memory.put(config, checkpoint, metadata);
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void> {
    this.calls.push("putWrites");
    return this.memory.putWrites(config, writes, taskId);
  }

  override async deleteThread(threadId: string): Promise<void> {
    this.calls.push("deleteThread");
    return this.memory.deleteThread(threadId);
  }
}

const thread = (id: string): RunnableConfig => ({ configurable: { thread_id: id } });

describe("#1553 AC3: checkpoints, interrupts and resume through the adapter", () => {
  it("interrupts at the question, checkpoints it, and resumes with Command to the end", async () => {
    const saver = new MemorySaver();
    const graph = approvalGraph(saver);

    const first = await graph.invoke({ log: [] }, thread("t1"));
    const paused = await graph.getState(thread("t1"));

    expect(first.log).toEqual(["drafted"]);
    expect(paused.next).toEqual(["approve"]);
    expect(paused.tasks[0]?.interrupts.map((i): unknown => i.value)).toEqual([{ ask: "ship it?" }]);

    const end = await graph.invoke(new Command({ resume: "yes" }), thread("t1"));
    const finished = await graph.getState(thread("t1"));

    expect(end.log).toEqual(["drafted", "approved:yes", "done"]);
    expect(finished.next).toEqual([]);
  });

  it("the checkpoint read back is the state's, its parent chain intact, versions increasing", async () => {
    const saver = new MemorySaver();
    const graph = approvalGraph(saver);
    await graph.invoke({ log: [] }, thread("t2"));
    await graph.invoke(new Command({ resume: "ok" }), thread("t2"));

    const latest = await saver.getTuple(thread("t2"));
    const history: CheckpointTuple[] = [];
    for await (const tuple of saver.list(thread("t2"))) history.push(tuple);

    expect(latest?.checkpoint.channel_values).toMatchObject({
      log: ["drafted", "approved:ok", "done"],
    });
    expect(history[0]?.checkpoint.id).toBe(latest?.checkpoint.id);
    // each checkpoint names the one before it, the oldest none
    for (const [index, tuple] of history.entries()) {
      expect(tuple.parentConfig?.configurable?.checkpoint_id).toBe(
        history[index + 1]?.checkpoint.id,
      );
    }
    const steps = history.map((tuple) => tuple.metadata?.step);
    expect(steps).toEqual([...steps].sort((a, b) => Number(b) - Number(a)));
  });

  it("a store's saver built on @agboss/core/stores drives the graph through every method LangGraph calls", async () => {
    const saver = new RecordingSaver();
    const graph = approvalGraph(saver);

    await graph.invoke({ log: [] }, thread("t3"));
    const resumed = await graph.invoke(new Command({ resume: "sure" }), thread("t3"));
    await saver.deleteThread("t3");

    expect(resumed.log).toEqual(["drafted", "approved:sure", "done"]);
    expect(new Set(saver.calls)).toEqual(new Set(["getTuple", "put", "putWrites", "deleteThread"]));
    expect(await saver.getTuple(thread("t3"))).toBeUndefined();
    // LangGraph hands a saver the versions of the channels each put changed (a store keeps only those)
    expect(saver.newVersions.some((versions) => Object.keys(versions).length > 0)).toBe(true);
  });

  it("pending writes of an interrupted step are kept and replayed on resume, not run twice", async () => {
    let drafted = 0;
    const saver = new MemorySaver();
    const Fan = Annotation.Root({
      done: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
    });
    const graph = new StateGraph(Fan)
      .addNode("draft", () => {
        drafted += 1;
        return { done: ["draft"] };
      })
      .addNode("ask", () => ({ done: [`ask:${String(interrupt("go?"))}`] }))
      .addNode("join", () => ({ done: ["join"] }))
      .addEdge(START, "draft")
      .addEdge(START, "ask")
      .addEdge(["draft", "ask"], "join")
      .addEdge("join", END)
      .compile({ checkpointer: saver });

    await graph.invoke({ done: [] }, thread("t4"));
    const paused = await saver.getTuple(thread("t4"));
    const end = await graph.invoke(new Command({ resume: "go" }), thread("t4"));

    expect(paused?.pendingWrites?.some(([, channel]) => channel === "done")).toBe(true);
    expect(drafted).toBe(1);
    expect(end.done).toEqual(expect.arrayContaining(["draft", "ask:go", "join"]));
  });

  it("a Send fans out one run per item and the reducer gathers them", async () => {
    const Items = Annotation.Root({
      items: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
      seen: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
    });
    const graph = new StateGraph(Items)
      .addNode("each", (item: { items: string[] }) => ({ seen: item.items }))
      .addConditionalEdges(START, (state) =>
        state.items.map((item) => new Send("each", { items: [item] })),
      )
      .addEdge("each", END)
      .compile({ checkpointer: new MemorySaver() });

    const out = await graph.invoke({ items: ["a", "b", "c"] }, thread("t5"));

    expect([...out.seen].sort()).toEqual(["a", "b", "c"]);
  });

  it("the interrupt is recognised as LangGraph's own; copyCheckpoint copies the maps a put may change", () => {
    const empty = emptyCheckpoint();
    const original: Checkpoint = {
      ...empty,
      channel_values: { log: ["x"] },
      channel_versions: { log: 1 },
      versions_seen: { draft: { log: 1 } },
    };
    const copy = copyCheckpoint(original);
    copy.channel_values.extra = 1;
    copy.channel_versions.log = 2;
    const seen = copy.versions_seen.draft;
    if (seen) seen.log = 2;

    expect(isGraphInterrupt(new GraphInterrupt([]))).toBe(true);
    expect(isGraphInterrupt(new Error("no"))).toBe(false);
    expect(empty.channel_values).toEqual({});
    expect(original.channel_values).toEqual({ log: ["x"] });
    expect(original.channel_versions).toEqual({ log: 1 });
    expect(original.versions_seen).toEqual({ draft: { log: 1 } });
  });
});
