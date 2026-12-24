/**
 * #1400: what the recovery sweep logs. A problem met at every look is told once, by its code and what it is about: its text
 * may hold a count or a time that is another one each time. The memory of what was told has an end.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ProblemLog } from "../../src/infrastructure/problem-log.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import {
  startRecoverySweep,
  SWEEP_EVERY,
  type RecoverySweep,
} from "../../src/infrastructure/recovery.js";
import { subjectsOf, UnreadableRecords } from "../../src/infrastructure/unreadable-records.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";

const logged = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

let sweep: RecoverySweep | undefined;
afterEach(async () => {
  await sweep?.stop();
  sweep = undefined;
});

/** A store that does not answer. */
const downOf = () =>
  new StoreError.Unavailable({
    store: "files",
    operation: "list",
    source: StoreOutcomeSource.Transport,
  });

const problem = (text: string, about?: string) => ({
  code: "recovery.failed",
  text,
  ...(about === undefined ? {} : { about: [about] }),
  isBroken: true,
});

describe("#1400: the problems of the recovery sweep, each told once", () => {
  it("one subject with another text each time is told once and remembered once", () => {
    const log = logged();
    const problems = new ProblemLog(log);

    for (let n = 0; n < 1_000; n += 1)
      problems.tell(problem(`file-${String(n)}, next try at ${String(n)}`, "the files"));

    expect(log.error).toHaveBeenCalledOnce();
    expect(problems.size).toBe(1);
  });

  it("another subject, another code and the detail of a known one are each told", () => {
    const log = logged();
    const problems = new ProblemLog(log);
    problems.tell(problem("a", "the files"));

    problems.tell(problem("b", "the orphans"));
    problems.tell({ ...problem("c", "the files"), code: "recovery.incompatible", isBroken: false });
    problems.tell(problem("d", "the files"), true);
    problems.tell(problem("e", "the files"), true);

    expect(log.error.mock.calls.map((call) => call[1] as string)).toEqual(["a", "b"]);
    expect(log.warn.mock.calls.map((call) => call[1] as string)).toEqual(["c"]);
    expect(log.debug.mock.calls.map((call) => call[1] as string)).toEqual(["d"]);
  });

  it("a problem is told again when one of its records is new", () => {
    const log = logged();
    const problems = new ProblemLog(log);
    const of = (...about: string[]) => ({ ...problem(about.join()), about });

    problems.tell(of("a", "b"));
    problems.tell(of("b"));
    problems.tell(of("b", "a"));
    problems.tell(of("b", "c"));

    expect(log.error.mock.calls.map((call) => call[1] as string)).toEqual(["a,b", "b,c"]);
  });

  it("with no subject its text is one, and past the most the one unseen for longest is forgotten", () => {
    const log = logged();
    const problems = new ProblemLog(log, 2);
    problems.tell(problem("a"));
    problems.tell(problem("b"));
    problems.tell(problem("a"));

    problems.tell(problem("c"));
    expect(problems.size).toBe(2);
    problems.tell(problem("a"));
    expect(log.error).toHaveBeenCalledTimes(3);

    problems.tell(problem("b"));
    expect(log.error).toHaveBeenCalledTimes(4);
    expect(problems.size).toBe(2);
  });
});

/** A look that could not read `errors`: the failure it ends with. */
async function failureOf(errors: readonly Error[], note = ""): Promise<unknown> {
  const met = new UnreadableRecords();
  for (const error of errors) await met.past(() => Promise.reject(error));
  try {
    met.check(note);
  } catch (error) {
    return error;
  }
  return undefined;
}
const unread = (facts: { record?: string; ids?: string; fields?: string }) =>
  new StoreError.UnreadableRecord(facts);

describe("#1400: what a failure is about", () => {
  it("records without ids are apart by their fields, and two kinds of record by their kind", async () => {
    const failure = await failureOf([
      unread({ record: "pause", fields: "a" }),
      unread({ record: "pause", fields: "b" }),
      unread({ record: "pause", ids: "x" }),
      unread({ record: "file", ids: "x" }),
    ]);

    expect(new Set(subjectsOf("the rows", failure)).size).toBe(4);
  });

  it("a record the text only counts is told once it is named", async () => {
    const files = Array.from({ length: 101 }, (_, n) =>
      unread({ record: "file", ids: `file-${String(n)}`, fields: "body" }),
    );
    const log = logged();
    const problems = new ProblemLog(log);
    const tell = async (errors: readonly Error[], note: string) => {
      const failure = await failureOf(errors, note);
      problems.tell({
        ...{ code: "recovery.failed", text: String(failure), isBroken: true },
        about: subjectsOf("the files", failure),
      });
    };

    await tell(files, "look 1");
    await tell(files, "look 2");
    expect(log.error).toHaveBeenCalledTimes(1);
    // the first ones are mended: the last one is named now
    await tell(files.slice(50), "look 3");

    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error.mock.calls[0]?.[1]).toContain("and 1 more");
    expect(log.error.mock.calls[1]?.[1]).toContain("file-100");
  });

  it("an error with no code is known by its text, one with a code by the records its caller names", () => {
    expect(subjectsOf("erasure j", new Error("a"))).toEqual(["erasure j: Error: a"]);
    const down = downOf();
    expect(subjectsOf("erasure j", down)).toEqual(["erasure j: store.unavailable"]);
    expect(subjectsOf("erasure j", down, ["r1", "r2"])).toEqual([
      "erasure j: store.unavailable: r1",
      "erasure j: store.unavailable: r2",
    ]);
  });
});

/** A sweep whose files are removed by `remove`. */
function sweeping(clock: VirtualClock, remove: () => Promise<number>) {
  const log = logged();
  sweep = startRecoverySweep({
    records: { findByStatus: () => Promise.resolve({ items: [] }) } as never,
    workflows: new Map(),
    log,
    signal: new AbortController().signal,
    clock,
    pauseRecordRetention: hours(24),
    expiries: [{ what: "the files", remove, retention: 0 }],
    pauses: {
      setAsideStaleNoticesBefore: () => Promise.resolve([]),
      deleteByResolvedAtBefore: () => Promise.resolve(),
    } as never,
  });
  return log;
}

describe("#1400: many sweeps over files the store refuses", () => {
  it("each refused file is named once, whatever count and time the text holds; a new kind of failure once more", async () => {
    const clock = new VirtualClock();
    let looks = 0;
    let isDown = false;
    /** The same file at every look, and from the tenth on a second one. */
    const remove = async (): Promise<number> => {
      looks += 1;
      if (isDown) throw downOf();
      const ids = looks < 10 ? ["file-a"] : ["file-a", "file-b"];
      const files = ids.map((id) => unread({ record: "a2a file", ids: id, fields: "body" }));
      const at = clock.now().toISOString();
      throw await failureOf(files, `look ${String(looks)}, the next try after ${at}`);
    };
    const log = sweeping(clock, remove);

    for (let n = 0; n < 20; n += 1) await clock.advance(SWEEP_EVERY);
    expect(looks).toBeGreaterThan(15);
    const texts = () => log.error.mock.calls.map((call) => call[1] as string);
    expect(texts()).toEqual([
      expect.stringContaining("file-a; look 1,"),
      expect.stringContaining("file-a, file-b; look 10,"),
    ]);

    isDown = true;
    for (let n = 0; n < 5; n += 1) await clock.advance(SWEEP_EVERY);
    expect(texts()).toHaveLength(3);
  });
});
