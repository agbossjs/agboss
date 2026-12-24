/**
 * Review 0.1.4 C3: between a run's thread and its `running` record nothing of the run exists for the idle sweep to see. A look
 * inside that gap, however long the gap is, never loses the run: its thread is made again for it and the record is written.
 */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { createSqliteTurnStore, type TurnStore } from "../../src/turns/index.js";
import { fakeDeps, routeTo, runText } from "../helpers.js";

/** A store that, once, takes every idle thread of the workflow right after the run's thread was made (`createThread`) or checked (`hasThread`). */
function sweptAfter(
  turns: TurnStore,
  workflow: string,
  call: "createThread" | "hasThread",
  beforeMade: (threadId: string) => Promise<unknown> = () => Promise.resolve(),
) {
  let looked = false;
  const look = async (): Promise<void> => {
    if (looked) return;
    looked = true;
    const cutoffs = new Map([[workflow, new Date("2100-01-01T00:00:00.000Z")]]);
    expect(await turns.deleteIdleThreads(cutoffs, () => Promise.resolve(true))).toBe(1);
  };
  return {
    ...turns,
    createThread: async (...args: Parameters<TurnStore["createThread"]>) => {
      // the thread is made again: whoever is quicker made it first
      if (looked && args[0].threadId !== undefined) await beforeMade(args[0].threadId);
      const id = await turns.createThread(...args);
      if (call === "createThread") await look();
      return id;
    },
    hasThread: async (...args: Parameters<TurnStore["hasThread"]>) => {
      const has = await turns.hasThread(...args);
      if (call === "hasThread") await look();
      return has;
    },
  } satisfies TurnStore;
}

const depsOf = async (turns: TurnStore) =>
  fakeDeps({ "test/router": [routeTo("alpha-agent")], "test/alpha": ["ok"] }, { turns });

describe("C3: a look between the thread and the running record of a run", () => {
  it("a new thread swept in the gap is made again: the run answers and its record is kept", async () => {
    const turns = createSqliteTurnStore(":memory:", () => new Date());
    const base = await depsOf(turns);
    const deps = { ...base, turns: sweptAfter(turns, base.config.name, "createThread") };

    await runText("Hi", deps);

    const [record, ...rest] = await turns.byStatus("answered", 10);
    expect(rest).toEqual([]);
    expect(await turns.hasThread(base.config.name, "default", record?.threadId ?? "")).toBe(true);
  });

  it("an owner's thread left as a tombstone in the gap is restarted for that owner, never another's", async () => {
    const turns = createSqliteTurnStore(":memory:", () => new Date());
    const base = await depsOf(turns);
    const workflow = base.config.name;
    await turns.createThread({ workflow, tenantId: "default", threadId: "chat", ownerId: "alice" });
    const deps = { ...base, turns: sweptAfter(turns, workflow, "hasThread") };

    await runText("Hi", deps, { threadId: "chat", ownerId: "alice" });

    const [record, ...rest] = await turns.byStatus("answered", 10);
    expect(rest).toEqual([]);
    expect(record?.threadId).toBe("chat");
    expect(await turns.threadOwner(workflow, "default", "chat")).toEqual({ owner: "alice" });
  });

  it("another owner who took the id in the gap keeps his thread: nothing of this run is written on it", async () => {
    const turns = createSqliteTurnStore(":memory:", () => new Date());
    const base = await depsOf(turns);
    const workflow = base.config.name;
    const taken = (threadId: string) =>
      turns.createThread({ workflow, tenantId: "default", threadId, ownerId: "bob" });
    const deps = { ...base, turns: sweptAfter(turns, workflow, "createThread", taken) };

    await expect(runText("Hi", deps)).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);

    const [thread] = await turns.byStatus("failed", 10);
    expect(thread).toBeUndefined();
    expect(await turns.byStatus("answered", 10)).toEqual([]);
  });

  it("a run that was stopped meanwhile does not bring its thread back", async () => {
    const turns = createSqliteTurnStore(":memory:", () => new Date());
    const base = await depsOf(turns);
    const stop = new AbortController();
    const deps = { ...base, turns: sweptAfter(turns, base.config.name, "createThread") };
    stop.abort();

    await expect(runText("Hi", deps, { signal: stop.signal })).rejects.toThrow();

    expect(await turns.byStatus("answered", 10)).toEqual([]);
  });

  it("a thread a caller named that is gone stays gone: it might be an erased one", async () => {
    const turns = createSqliteTurnStore(":memory:", () => new Date());
    const base = await depsOf(turns);
    const workflow = base.config.name;
    await turns.createThread({ workflow, tenantId: "default", threadId: "chat" });
    const deps = { ...base, turns: sweptAfter(turns, workflow, "hasThread") };

    await expect(runText("Hi", deps, { threadId: "chat" })).rejects.toBeInstanceOf(
      ExecutionError.UnknownThread,
    );

    expect(await turns.hasThread(workflow, "default", "chat")).toBe(false);
  });
});
