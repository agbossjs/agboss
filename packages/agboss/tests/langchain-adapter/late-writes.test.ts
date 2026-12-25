/**
 * #1852: `storeLateWrites` persists a task's whole write (state channels + branch edges) after its
 * pass's abort signal fired, on every supported LangGraph version (installed and floor), and fails
 * loudly when the LangGraph runtime lacks the internal hooks it depends on.
 */
import { describe, expect, it } from "vitest";
import {
  Annotation,
  END,
  MemorySaver,
  Send,
  START,
  StateGraph,
  type RunnableConfig,
} from "../../src/langchain-adapter/index.js";
import {
  IncompatibleLangGraphError,
  storeLateWrites,
} from "../../src/langchain-adapter/late-writes.js";

const State = Annotation.Root({
  log: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  cursor: Annotation<string>({ reducer: (_, b) => b, default: () => "" }),
});

const gate = () => {
  let open: () => void = () => undefined;
  const p = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { p, open };
};

const waitUntil = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise((r) => setTimeout(r, 5));
};

interface ScenarioOptions {
  readonly branches?: boolean;
  readonly viaError?: boolean;
  readonly inChild?: boolean;
}

async function runLateScenario({
  branches = false,
  viaError = false,
  inChild = false,
}: ScenarioOptions) {
  const saver = new MemorySaver();
  const release = gate();
  const began = gate();
  const runs = { pay: 0, quick: 0, after: 0 };
  let finished = false;
  let channels: readonly string[] = [];
  let sawAbortedBeforeStore = false;

  const pay = async (_state: typeof State.State, config?: RunnableConfig) => {
    runs.pay += 1;
    began.open();
    if (runs.pay === 1) await release.p;
    const update = { log: ["paid"], cursor: "after" };
    if (config?.signal?.aborted === true) {
      sawAbortedBeforeStore = true;
      channels = await storeLateWrites({
        graph: inner,
        saver,
        nodeName: "pay",
        update,
        config,
      });
    }
    finished = true;
    return update;
  };
  const quick = async () => {
    runs.quick += 1;
    if (viaError && runs.quick === 1) {
      await began.p;
      throw new Error("sibling failed");
    }
    return { log: ["quick"], cursor: "after" };
  };
  const after = () => {
    runs.after += 1;
    return { log: ["after"], cursor: "" };
  };
  const next = (state: typeof State.State) => (state.cursor === "" ? END : state.cursor);

  const inner = new StateGraph(State)
    .addNode("pay", pay)
    .addNode("quick", quick)
    .addNode("after", after)
    .addConditionalEdges(START, () =>
      branches ? [new Send("pay", {}), new Send("quick", {})] : "pay",
    )
    .addConditionalEdges("pay", next, ["after", END])
    .addConditionalEdges("quick", next, ["after", END])
    .addConditionalEdges("after", next, ["after", END])
    .compile({ checkpointer: inChild ? true : saver });

  const graph = inChild
    ? new StateGraph(State)
        .addNode("child", (state: typeof State.State, config?: RunnableConfig) => {
          const rest = { ...config?.configurable };
          delete rest.checkpoint_id;
          return inner.invoke(state, { ...config, configurable: rest });
        })
        .addEdge(START, "child")
        .addEdge("child", END)
        .compile({ checkpointer: saver })
    : inner;

  const stop = new AbortController();
  const conf: RunnableConfig = { configurable: { thread_id: "t" } };
  const pass = graph
    .invoke({ log: [], cursor: "" }, { ...conf, signal: stop.signal })
    .catch(() => undefined);
  await began.p;
  await new Promise((r) => setTimeout(r, 20));
  if (viaError) {
    await pass;
  } else {
    stop.abort(new Error("cancelled"));
    await pass;
  }
  release.open();
  await waitUntil(() => finished);
  await new Promise((r) => setTimeout(r, 20));
  const resumed = await graph.invoke(null, conf);
  return { runs, channels, sawAbortedBeforeStore, log: resumed.log };
}

describe("#1852 storeLateWrites", () => {
  it("stores a late single step's whole write (channels + branch edge) so resume does not rerun it", async () => {
    const out = await runLateScenario({});
    expect(out.sawAbortedBeforeStore).toBe(true);
    expect(out.channels).toContain("log");
    expect(out.channels).toContain("cursor");
    expect(out.channels.some((ch) => ch.startsWith("branch:to:"))).toBe(true);
    expect(out.runs).toEqual({ pay: 1, quick: 0, after: 1 });
    expect(out.log).toEqual(["paid", "after"]);
  });

  it("stores a late parallel branch's whole write after an abort", async () => {
    const out = await runLateScenario({ branches: true });
    expect(out.sawAbortedBeforeStore).toBe(true);
    expect(out.runs).toEqual({ pay: 1, quick: 1, after: 1 });
    expect(out.log).toEqual(["paid", "quick", "after"]);
  });

  it("stores a late parallel branch's whole write after a sibling threw", async () => {
    const out = await runLateScenario({ branches: true, viaError: true });
    expect(out.sawAbortedBeforeStore).toBe(true);
    expect(out.runs.pay).toBe(1);
    expect(out.runs.after).toBe(1);
    expect(out.log).toEqual(["paid", "quick", "after"]);
  });

  it("stores a late step's whole write inside a nested graph (without checkpoint_id key)", async () => {
    const out = await runLateScenario({ inChild: true, branches: true });
    expect(out.sawAbortedBeforeStore).toBe(true);
    expect(out.runs).toEqual({ pay: 1, quick: 1, after: 1 });
    expect(out.log).toEqual(["paid", "quick", "after"]);
  });

  it("propagates a saver failure when putWrites is refused", async () => {
    const saver = new MemorySaver();
    const refusingSaver = Object.create(saver) as MemorySaver;
    refusingSaver.putWrites = () => Promise.reject(new Error("lease lost"));
    const graph = {
      nodes: {
        pay: {
          getWriters: () => [
            {
              invoke: async (_update: unknown, conf?: RunnableConfig) => {
                const send = conf?.configurable?.__pregel_send as
                  ((writes: readonly (readonly [string, unknown])[]) => void) | undefined;
                expect(conf?.signal?.aborted).toBe(false);
                send?.([["log", ["paid"]]]);
              },
            },
          ],
        },
      },
    };
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      storeLateWrites({
        graph,
        saver: refusingSaver,
        nodeName: "pay",
        update: { log: ["paid"] },
        config: {
          signal: aborted.signal,
          configurable: {
            thread_id: "t",
            checkpoint_ns: "pay:1|task",
            checkpoint_id: "cp-1",
            __pregel_task_id: "task-1",
            __pregel_send: () => undefined,
          },
        },
      }),
    ).rejects.toThrow("lease lost");
  });

  it("fails loudly with IncompatibleLangGraphError when expected LangGraph internals are absent", async () => {
    const saver = new MemorySaver();
    const validConfig: RunnableConfig = {
      configurable: {
        thread_id: "t",
        checkpoint_ns: "pay:1|task",
        checkpoint_id: "cp-1",
        __pregel_task_id: "task-1",
        __pregel_send: () => undefined,
      },
    };
    const validGraph = { nodes: { pay: { writers: [{ invoke: () => Promise.resolve() }] } } };

    await expect(
      storeLateWrites({ graph: validGraph, saver, nodeName: "pay", update: {}, config: {} }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({
        graph: validGraph,
        saver,
        nodeName: "pay",
        update: {},
        config: { configurable: { ...validConfig.configurable, __pregel_send: undefined } },
      }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({
        graph: validGraph,
        saver,
        nodeName: "pay",
        update: {},
        config: { configurable: { ...validConfig.configurable, __pregel_task_id: "" } },
      }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({
        graph: validGraph,
        saver,
        nodeName: "pay",
        update: {},
        config: { configurable: { ...validConfig.configurable, checkpoint_id: undefined } },
      }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({ graph: {}, saver, nodeName: "pay", update: {}, config: validConfig }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({
        graph: { nodes: { pay: {} } },
        saver,
        nodeName: "pay",
        update: {},
        config: validConfig,
      }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);

    await expect(
      storeLateWrites({
        graph: { nodes: { pay: { writers: [{}] } } },
        saver,
        nodeName: "pay",
        update: {},
        config: validConfig,
      }),
    ).rejects.toBeInstanceOf(IncompatibleLangGraphError);
  });
});
