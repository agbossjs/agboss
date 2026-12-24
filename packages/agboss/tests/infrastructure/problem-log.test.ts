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
  about,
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

describe("#1400: many sweeps over files the store refuses, other ones each time", () => {
  it("are logged once, and a new kind of failure once more", async () => {
    const clock = new VirtualClock();
    const log = logged();
    let looks = 0;
    let isDown = false;
    const remove = (): Promise<number> => {
      looks += 1;
      const ids = `file-${String(looks)}; the next try after ${clock.now().toISOString()}`;
      return Promise.reject(
        isDown
          ? new Error(`down at ${ids}`)
          : new StoreError.UnreadableRecord({ record: "a2a file", ids, fields: "body" }),
      );
    };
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

    for (let n = 0; n < 20; n += 1) await clock.advance(SWEEP_EVERY);
    expect(looks).toBeGreaterThan(15);
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      "recovery.failed",
      expect.stringContaining("file-1;"),
      expect.anything(),
    );

    isDown = true;
    for (let n = 0; n < 20; n += 1) await clock.advance(SWEEP_EVERY);
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});
