/**
 * #1471, decision 25 — a checkpoint write that is in flight when its tree's erasure completes does not survive it:
 * the in-memory saver's write awaits before it stores, so the refusal brackets the await.
 */
import type { RunnableConfig } from "@langchain/core/runnables";
import { emptyCheckpoint } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";

/** What the saver serialises with: LangGraph's own serializer protocol, named through the saver's constructor. */
type Serde = NonNullable<ConstructorParameters<typeof InMemoryCheckpointSaver>[0]>;

/** A saver whose serialising waits for `release()` once `hold()` was called, so an erasure can complete in between. */
function slowSaver(): {
  readonly saver: InMemoryCheckpointSaver;
  readonly hold: () => void;
  readonly release: () => void;
  readonly reached: Promise<void>;
} {
  let release = (): void => undefined;
  let reach = (): void => undefined;
  let held = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const serde: Serde = {
    dumpsTyped: async (value) => {
      if (held) {
        reach();
        await gate;
      }
      return ["json", new TextEncoder().encode(JSON.stringify(value))];
    },
    loadsTyped: (_type, data) =>
      Promise.resolve(
        JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as unknown,
      ),
  };
  return {
    saver: new InMemoryCheckpointSaver(serde),
    hold: () => {
      held = true;
    },
    release,
    reached,
  };
}

const config: RunnableConfig = {
  configurable: { thread_id: "r-1", checkpoint_ns: "", root_execution_id: "r-1" },
};

const erasure = {
  scope: { kind: ErasureKind.Tenant, tenantId: "acme" },
  keys: () => Promise.resolve({ roots: ["r-1"], threads: [] }),
} as const;

describe("#1471: a checkpoint write in flight across its tree's erasure", () => {
  it("a put is refused and takes nothing with it", async () => {
    const { saver, hold, release, reached } = slowSaver();
    await saver.put(
      config,
      { ...emptyCheckpoint(), id: "c-1" },
      { source: "loop", step: 0, parents: {} },
    );
    hold();
    const late = saver.put(
      config,
      { ...emptyCheckpoint(), id: "c-2" },
      { source: "loop", step: 1, parents: {} },
    );
    const refused = expect(late).rejects.toMatchObject({ code: "execution.erased" });
    await reached;
    await saver.eraseData(erasure);
    release();
    await refused;
    expect(await saver.getTuple(config)).toBeUndefined();
  });

  it("a putWrites is refused and takes nothing with it", async () => {
    const { saver, hold, release, reached } = slowSaver();
    await saver.put(
      config,
      { ...emptyCheckpoint(), id: "c-1" },
      { source: "loop", step: 0, parents: {} },
    );
    hold();
    const late = saver.putWrites(
      { configurable: { ...config.configurable, checkpoint_id: "c-1" } },
      [["messages", "late"]],
      "task",
    );
    const refused = expect(late).rejects.toMatchObject({ code: "execution.erased" });
    await reached;
    await saver.eraseData(erasure);
    release();
    await refused;
    expect(await saver.getTuple(config)).toBeUndefined();
    expect(Object.keys(saver.writes)).toEqual([]);
  });
});
