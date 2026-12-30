/**
 * #1661: which turns a compaction summarises now: older than the window, none past a turn that has not ended, and what the
 * thread's `keptHistory` is about to remove at once.
 */
import { describe, expect, it, vi } from "vitest";
import { TurnLimit } from "../../src/config/types.js";
import { MOST_TURNS_HELD, dueOf, turnsDue } from "../../src/run/compaction-due.js";
import {
  storedSummaryBytes,
  storedTurnBytes,
  type Turn,
  type TurnStatus,
} from "../../src/turns/index.js";
import { bytes, usd } from "../../src/units/index.js";

const turnOf = (id: string, status: TurnStatus = "answered"): Turn => ({
  id,
  runId: id,
  threadId: "t",
  tenantId: "default",
  workflow: "w",
  createdAt: "2026-01-01T00:00:00.000Z",
  task: `start ${id}`,
  replyWith: status === "answered" ? `finish ${id}` : "",
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

const answered = (from: number, to: number): Turn[] =>
  Array.from({ length: to - from + 1 }, (_, at) => turnOf(`t${String(from + at)}`));
const ids = (turns: readonly Turn[]): string[] => turns.map(({ id }) => id);
const every = (turnsBetweenCompactions: number, window: number | TurnLimit.All = 2) => ({
  window,
  turnsBetweenCompactions,
});

describe("#1661: dueOf", () => {
  it("the turns older than the window, once enough of them have gathered", () => {
    expect(ids(dueOf(every(3), answered(1, 4), []))).toEqual([]);
    expect(ids(dueOf(every(3), answered(1, 5), []))).toEqual(["t1", "t2", "t3"]);
    expect(dueOf(every(1, TurnLimit.All), answered(1, 9), [])).toEqual([]);
    expect(dueOf(every(1), answered(1, 1), [])).toEqual([]);
  });

  it.each(["running", "paused", "queued"] as const)(
    "never one past a %s turn: what it answers later would be covered unread",
    (status) => {
      const records = [...answered(1, 2), turnOf("live", status), ...answered(4, 9)];

      expect(ids(dueOf(every(1), records, []))).toEqual(["t1", "t2"]);
      expect(dueOf(every(3), records, [])).toEqual([]);
      expect(dueOf(every(1), records.slice(2), [])).toEqual([]);
    },
  );

  it("a failed run holds nothing up, and is not counted", () => {
    const records = [turnOf("bad", "failed"), ...answered(1, 3)];

    expect(ids(dueOf(every(1), records, []))).toEqual(["t1"]);
  });

  it("a failed run before an unfinished turn lets none behind that turn through", () => {
    const records = [turnOf("bad", "failed"), ...answered(1, 2), turnOf("live", "paused")];

    expect(ids(dueOf(every(1), [...records, ...answered(4, 9)], []))).toEqual(["t1", "t2"]);
  });

  it("only the turns behind the unfinished one are counted as waiting for it, not those before", () => {
    const records = [...answered(1, 15), turnOf("live", "paused"), ...answered(17, 26)];

    expect(ids(dueOf(every(1), records, []))).toEqual(ids(answered(1, 15)));
  });

  it("goes on without the unfinished turn once twenty finished ones wait behind it", () => {
    const behind = (count: number) => [turnOf("live", "paused"), ...answered(1, count + 2)];

    expect(MOST_TURNS_HELD).toBe(20);
    expect(dueOf(every(1), behind(19), [])).toEqual([]);
    expect(dueOf(every(1), behind(20), [])).toHaveLength(20);
  });

  it("what the thread's limits remove next is summarised now, whatever the window, the pace and an unfinished turn say", () => {
    const records = answered(1, 4);
    const [one, two, three] = records;
    if (one === undefined || two === undefined || three === undefined) throw new Error("turns");

    expect(ids(dueOf(every(9), records, [one]))).toEqual(["t1", "t2"]);
    expect(ids(dueOf(every(9), records, [one, two, three]))).toEqual(["t1", "t2", "t3"]);
    expect(ids(dueOf(every(9, TurnLimit.All), records, [one]))).toEqual(["t1"]);
    const held = [turnOf("live", "paused"), ...records];
    expect(ids(dueOf(every(9), held, [one]))).toEqual(["t1", "t2"]);
    // a failed run that goes is nothing to summarise
    expect(dueOf(every(9), records, [turnOf("bad", "failed")])).toEqual([]);
  });
});

describe("#1661: turnsDue", () => {
  const compaction = { name: "a-memory", summaryQueueLength: 3, ...every(5) };
  const due = async (keptHistory: unknown, uncovered: readonly Turn[], text = "") => {
    const latestSummaries = vi.fn(() => Promise.resolve(text === "" ? [] : [{ text }]));
    const deps = {
      turns: { uncovered: () => Promise.resolve(uncovered), latestSummaries },
      memories: keptHistory === undefined ? undefined : { keeping: [{ keptHistory }] },
    };
    const turns = await turnsDue(
      deps as never,
      { compactions: [compaction] } as never,
      compaction as never,
      { tenantId: "default", threadId: "t" },
    );
    return { turns: ids(turns), latestSummaries };
  };

  it("compacts before its pace when the size leaves no room for a turn not summarised yet, the summaries counted", async () => {
    const records = answered(1, 5);
    const all = records.reduce((sum, turn) => sum + storedTurnBytes(turn), 0);
    const summary = storedSummaryBytes({ text: "so far" });

    expect((await due(undefined, records)).turns).toEqual([]);
    expect((await due({ maxSize: bytes(all) }, records)).turns).toEqual([]);
    expect((await due({ maxSize: bytes(all - 1) }, records)).turns).toEqual(["t1", "t2", "t3"]);
    expect((await due({ maxSize: bytes(all + summary) }, records, "so far")).turns).toEqual([]);
    const { turns, latestSummaries } = await due({ maxSize: bytes(all) }, records, "so far");
    expect(turns).toEqual(["t1", "t2", "t3"]);
    expect(latestSummaries).toHaveBeenCalledWith("default", "t", "a-memory", 3);
  });
});
