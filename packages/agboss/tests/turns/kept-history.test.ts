/**
 * #1661: which Turns of a thread are past its `keptHistory` (`turnsPastLimits`), and the stored size they count by.
 */
import { describe, expect, it } from "vitest";
import {
  assertKeptLimits,
  isReadableTurn,
  storedSummaryBytes,
  storedTurnBytes,
  turnsPastLimits,
  type KeptHistoryLimit,
  type TurnStatus,
} from "../../src/turns/index.js";
import { bytes } from "../../src/units/index.js";

/** `a10`: answered, 10 bytes; `f`: failed, `r`: running, `p`: paused, `q`: queued, `w`: written — oldest first. */
const STATUSES: Readonly<Record<string, TurnStatus>> = {
  a: "answered",
  w: "written",
  f: "failed",
  g: "guarded",
  c: "cancelled",
  s: "stopped",
  r: "running",
  p: "paused",
  q: "queued",
};

/** What is left of a thread written as words, oldest first, each word its place and itself. */
function left(thread: string, limits: readonly KeptHistoryLimit[], summaryBytes = 0): string {
  const rows = thread.split(" ").map((word) => ({
    word,
    status: STATUSES[word.charAt(0)] ?? "answered",
    isReadable: /^[aw]/u.test(word),
    bytes: Number(word.slice(1)),
  }));
  const gone = turnsPastLimits(rows.toReversed(), limits, summaryBytes);
  // oldest first, as the store removes them
  expect(gone).toEqual(rows.filter((row) => gone.includes(row)));
  return rows
    .filter((row) => !gone.includes(row))
    .map(({ word }) => word)
    .join(" ");
}

const size = (maxSize: number) => ({ maxSize: bytes(maxSize) });

describe("#1661: turnsPastLimits", () => {
  it.each([
    // a number of turns
    ["a1 a2 a3", [{ maxTurns: 3 }], "a1 a2 a3"],
    ["a1 a2 a3", [{ maxTurns: 2 }], "a2 a3"],
    ["a1 w2 a3", [{ maxTurns: 2 }], "w2 a3"],
    // a size: exactly full fits, and a small old turn behind one that did not fit goes too
    ["a10 a20 a30", [size(50)], "a20 a30"],
    ["a10 a20 a30", [size(49)], "a30"],
    ["a1 a20 a30", [size(31)], "a30"],
    // both: the one reached first
    ["a10 a10 a10 a10", [{ maxTurns: 3, ...size(20) }], "a10 a10"],
    ["a10 a10 a10 a10", [{ maxTurns: 1, ...size(20) }], "a10"],
    // the newest turn stays whatever it takes
    ["a10 a99", [size(5)], "a99"],
    // a memory's own limit keeps what another's would not
    ["a1 a1 a1 a1", [{ maxTurns: 1 }, { maxTurns: 3 }], "a1 a1 a1"],
    ["a10 a10 a10", [{ maxTurns: 1 }, size(20)], "a10 a10"],
  ])("%s within %j leaves %s", (thread, limits, kept) => {
    expect(left(thread, limits)).toBe(kept);
  });

  it("a run that may still move takes its part of the size once", () => {
    expect(left("f10 r10", [size(25)])).toBe("f10 r10");
    expect(left("f10 r10", [size(19)])).toBe("r10");
  });

  it("the summaries take their part of the size", () => {
    expect(left("a10 a20 a30", [size(60)], 10)).toBe("a20 a30");
    expect(left("a10 a20 a30", [size(60)], 1000)).toBe("a30");
  });

  it.each([
    ["r5 a5 p5 a5 q5 a5", [{ maxTurns: 1 }], "r5 p5 q5 a5"],
    // what may still move is stored too: it leaves the others less room
    ["a10 r10 a10 a10", [size(30)], "r10 a10 a10"],
    ["a10 a10 p100", [size(30)], "a10 p100"],
  ])("a turn that may still move stays: %s within %j leaves %s", (thread, limits, kept) => {
    expect(left(thread, limits)).toBe(kept);
  });

  it.each([
    // C1: failed runs never push the conversation out, by number or by size
    ["a1 a1 f1 f1 f1 f1", [{ maxTurns: 2 }], "a1 a1 f1 f1"],
    ["a10 a10 f50 g50 c50", [size(20)], "a10 a10 c50"],
    ["a10 a10 f5 s5", [size(25)], "a10 a10 s5"],
    // and go with the turns older than the limit
    ["f1 a1 f1 a1 f1 a1", [{ maxTurns: 2 }], "f1 a1 f1 a1"],
    ["f1 f1 f1", [{ maxTurns: 1 }], "f1"],
    // one that may still move is among the newest of them
    ["f1 f1 q1 a1", [{ maxTurns: 2 }], "f1 q1 a1"],
    // the newest run of all stays even without room; one behind the newest turn does not
    ["a10 f99", [size(10)], "a10 f99"],
    ["f99 a10", [size(10)], "a10"],
  ])("a run that is no turn: %s within %j leaves %s", (thread, limits, kept) => {
    expect(left(thread, limits)).toBe(kept);
  });

  it.each([
    [[]],
    [[{}]],
    [[{ maxTurns: 0 }]],
    [[{ maxTurns: 1.5 }]],
    [[{ maxSize: 0 }]],
    [[{ maxSize: Number.NaN }]],
    [[{ maxSize: Number.POSITIVE_INFINITY }]],
    [[{ maxTurns: 5 }, { maxTurns: -1 }]],
  ])("%j is no limit", (limits) => {
    expect(() => turnsPastLimits([], limits as never, 0)).toThrow(RangeError);
    // what a store of your own asks before it removes a summary (#1609)
    expect(() => {
      assertKeptLimits(limits as never);
    }).toThrow(RangeError);
  });
});

describe("#1661: the stored size", () => {
  const turn = { task: "", replyWith: "", stopReason: "", route: [], steps: [] };

  it("is the UTF-8 length of the JSON of each text", () => {
    expect(storedTurnBytes(turn)).toBe(10);
    expect(storedTurnBytes({ ...turn, task: "ab" })).toBe(12);
    expect(storedTurnBytes({ ...turn, replyWith: "\u20ac\n" })).toBe(15);
    expect(storedTurnBytes({ ...turn, stopReason: "abc" })).toBe(13);
    expect(storedTurnBytes({ ...turn, route: ["a", "b"] })).toBe(17);
    expect(storedTurnBytes({ ...turn, steps: [{ agent: "a", content: "b" }] })).toBe(37);
    expect(storedSummaryBytes({ text: '"' })).toBe(4);
  });

  it("a turn is read when it was answered or written, with a reply", () => {
    expect(isReadableTurn({ status: "answered", replyWith: "x" })).toBe(true);
    expect(isReadableTurn({ status: "written", replyWith: "x" })).toBe(true);
    expect(isReadableTurn({ status: "answered", replyWith: "" })).toBe(false);
    expect(isReadableTurn({ status: "failed", replyWith: "x" })).toBe(false);
  });
});
