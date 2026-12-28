/**
 * #1615 AC1: the 5-field cron grammar, with no dependency. Every case states the field sets it must give.
 */
import { describe, expect, it } from "vitest";
import {
  cronCanMatch,
  isCronProblem,
  parseCron,
  type CronSpec,
} from "../../src/schedules/cron-parser.js";

const spec = (expression: string): CronSpec => {
  const parsed = parseCron(expression);
  if (isCronProblem(parsed)) throw new Error(parsed.problem);
  return parsed;
};
const problem = (expression: string): string => {
  const parsed = parseCron(expression);
  if (!isCronProblem(parsed)) throw new Error(`"${expression}" parsed`);
  return parsed.problem;
};
const range = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let n = from; n <= to; n += step) out.push(n);
  return out;
};
const sorted = (set: ReadonlySet<number>): number[] => [...set].sort((a, b) => a - b);

describe("#1615 cron grammar", () => {
  it("reads * as the whole range of each field", () => {
    const all = spec("* * * * *");
    expect(sorted(all.minutes)).toEqual(range(0, 59));
    expect(sorted(all.hours)).toEqual(range(0, 23));
    expect(sorted(all.daysOfMonth)).toEqual(range(1, 31));
    expect(sorted(all.months)).toEqual(range(1, 12));
    expect(sorted(all.daysOfWeek)).toEqual(range(0, 6));
    expect(all.dayFieldsOr).toBe(false);
  });

  it("reads lists, ranges and steps", () => {
    const parsed = spec("0,30 9-17/2 1,15 */3 1-5");
    expect(sorted(parsed.minutes)).toEqual([0, 30]);
    expect(sorted(parsed.hours)).toEqual([9, 11, 13, 15, 17]);
    expect(sorted(parsed.daysOfMonth)).toEqual([1, 15]);
    expect(sorted(parsed.months)).toEqual([1, 4, 7, 10]);
    expect(sorted(parsed.daysOfWeek)).toEqual([1, 2, 3, 4, 5]);
    expect(sorted(spec("*/20 * * * *").minutes)).toEqual([0, 20, 40]);
    expect(sorted(spec("5 * * * *").minutes)).toEqual([5]);
    expect(sorted(spec("59 23 31 12 *").minutes)).toEqual([59]);
  });

  it("reads month and day names in any case, also in ranges", () => {
    const parsed = spec("0 0 * jan-Mar,DEC sun,Wed-fri");
    expect(sorted(parsed.months)).toEqual([1, 2, 3, 12]);
    expect(sorted(parsed.daysOfWeek)).toEqual([0, 3, 4, 5]);
    expect(sorted(spec("0 0 * * SAT").daysOfWeek)).toEqual([6]);
    expect(sorted(spec("0 0 * FEB,APR,MAY,JUN,JUL,AUG,SEP,OCT,NOV *").months)).toEqual([
      2, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(sorted(spec("0 0 * * TUE,THU").daysOfWeek)).toEqual([2, 4]);
  });

  it("reads 0 and 7 as Sunday", () => {
    expect(sorted(spec("0 0 * * 7").daysOfWeek)).toEqual([0]);
    expect(sorted(spec("0 0 * * 0").daysOfWeek)).toEqual([0]);
    expect(sorted(spec("0 0 * * 5-7").daysOfWeek)).toEqual([0, 5, 6]);
    expect(sorted(spec("0 0 * * 0-7").daysOfWeek)).toEqual(range(0, 6));
    expect(sorted(spec("0 0 * * 0-7/7").daysOfWeek)).toEqual([0]);
  });

  it("tolerates surrounding and repeated whitespace", () => {
    expect(sorted(spec("  1   2 3\t4  5 ").minutes)).toEqual([1]);
  });

  it("ORs the day fields only when both are restricted (Vixie: a field starting with * is not)", () => {
    expect(spec("0 0 13 * 5").dayFieldsOr).toBe(true);
    expect(spec("0 0 13 * *").dayFieldsOr).toBe(false);
    expect(spec("0 0 * * 5").dayFieldsOr).toBe(false);
    expect(spec("0 0 */2 * 5").dayFieldsOr).toBe(false);
    expect(spec("0 0 13 * */2").dayFieldsOr).toBe(false);
  });

  it.each([
    ["", "has 1"],
    ["* * * *", "has 4"],
    ["0 0 * * * *", "has 6"],
    ["@daily", "has 1"],
    ["60 * * * *", 'minute: "60" is out of range 0-59'],
    ["* 24 * * *", 'hour: "24" is out of range 0-23'],
    ["* * 0 * *", 'day-of-month: "0" is out of range 1-31'],
    ["* * 32 * *", 'day-of-month: "32" is out of range 1-31'],
    ["* * * 13 *", 'month: "13" is out of range 1-12'],
    ["* * * 0 *", 'month: "0" is out of range 1-12'],
    ["* * * * 8", 'day-of-week: "8" is out of range 0-7'],
    ["* * * * FUNDAY", 'day-of-week: "FUNDAY" is out of range 0-7'],
    ["* * * FOO *", 'month: "FOO" is out of range 1-12'],
    ["*/0 * * * *", "the step of"],
    ["*/-1 * * * *", "the step of"],
    ["*/x * * * *", "the step of"],
    ["*/2x * * * *", "the step of"],
    ["*/ * * * *", "the step of"],
    ["*/2/3 * * * *", "has two steps"],
    ["5/15 * * * *", "has a step but no range"],
    ["1-99 * * * *", "is out of range"],
    ["30-10 * * * *", "runs backwards"],
    ["1-2-3 * * * *", "is not a range"],
    ["1,,2 * * * *", "is out of range"],
    ["? * * * *", "is out of range"],
    ["L * * * *", "is out of range"],
    ["* * * * 1#2", "is out of range"],
    ["-1 * * * *", "is out of range"],
    ["1.5 * * * *", "is out of range"],
  ])("refuses %j", (expression, why) => {
    expect(problem(expression)).toContain(why);
  });

  it("refuses a bad later field after good earlier ones, naming the field", () => {
    expect(problem("0 0 1 1 9")).toContain("day-of-week");
    expect(problem("0 99 1 1 1")).toContain("hour");
  });

  it("knows whether any calendar date can match", () => {
    expect(cronCanMatch(spec("0 0 29 2 *"))).toBe(true);
    expect(cronCanMatch(spec("0 0 31 4 *"))).toBe(false);
    expect(cronCanMatch(spec("0 0 31 2 *"))).toBe(false);
    expect(cronCanMatch(spec("0 0 30 2 *"))).toBe(false);
    expect(cronCanMatch(spec("0 0 31 1,2 *"))).toBe(true);
    expect(cronCanMatch(spec("0 0 1,31 2 *"))).toBe(true);
    expect(cronCanMatch(spec("0 0 31 2 1"))).toBe(true);
    expect(cronCanMatch(spec("0 0 31 * *"))).toBe(true);
  });
});
