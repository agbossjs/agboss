/**
 * #1400: what the recovery sweep logs. A problem met at every look is told once, by its code and what it is about: its text
 * may hold a count or a time that is another one each time. The memory of what was told has an end.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ProblemLog } from "../../src/infrastructure/problem-log.js";
import {
  startRecoverySweep,
  SWEEP_EVERY,
  type RecoverySweep,
} from "../../src/infrastructure/recovery.js";
import { UnreadableRecords } from "../../src/infrastructure/unreadable-records.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours } from "../../src/units/index.js";

const logged = () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() });

let sweep: RecoverySweep | undefined;
afterEach(async () => {
  await sweep?.stop();
  sweep = undefined;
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

/** A sweep whose files are removed by `remove`. */
function sweeping(clock: VirtualClock, remove: () => Promise<number>) {
  const log = logged();
  sweep = startRecoverySweep({
    records: { findByStatus: () => Promise.resolve({ items: [] }) } as never,
    workflows: new Map(),
    log: log as never,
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
    const remove = (): Promise<number> => {
      looks += 1;
      if (isDown) return Promise.reject(new StoreError.Unavailable({ message: "down" }));
      const met = new UnreadableRecords();
      for (const id of looks < 10 ? ["file-a"] : ["file-a", "file-b"])
        met.add(new StoreError.UnreadableRecord({ record: "a2a file", ids: id, fields: "body" }));
      return Promise.resolve().then(() => {
        met.check(`look ${String(looks)}, the next try after ${clock.now().toISOString()}`);
        return 0;
      });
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
