/** #1859 — the pace at which one worker takes the same child up again: 1 s, doubled to a minute, forgotten by an unpause. */
import { describe, expect, it } from "vitest";
import { ReclaimPacing } from "../../src/app/remote/reclaim-pacing.js";

function pacingOf() {
  let now = 0;
  const pacing = new ReclaimPacing({ now: () => new Date(now) });
  /** The seconds until `key` may be taken up, counted on from now. */
  const waited = (key: string): number => {
    let count = 0;
    while (pacing.isWaiting(key)) {
      now += 1000;
      count += 1;
    }
    return count;
  };
  return { pacing, waited, pass: (count: number) => (now += count * 1000) };
}

describe("#1859: ReclaimPacing", () => {
  it("a child given back again and again waits twice as long each time, a minute at most", () => {
    const { pacing, waited } = pacingOf();
    expect(pacing.isWaiting("a")).toBe(false);
    const waits = Array.from({ length: 9 }, () => {
      pacing.reclaimed("a");
      return waited("a");
    });
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });

  it("one child's wait is not another's", () => {
    const { pacing } = pacingOf();
    pacing.reclaimed("a");
    expect([pacing.isWaiting("a"), pacing.isWaiting("b")]).toEqual([true, false]);
  });

  it("an unpaused child is taken up at once, and its waits start again from the first", () => {
    const { pacing, waited } = pacingOf();
    for (let time = 0; time < 7; time += 1) {
      pacing.reclaimed("a");
      waited("a");
    }
    pacing.reclaimed("a");
    expect(pacing.isWaiting("a")).toBe(true);
    pacing.forget("a");
    expect(pacing.isWaiting("a")).toBe(false);
    pacing.reclaimed("a");
    expect(waited("a")).toBe(1);
  });

  it("a child that ran longer than its wait starts anew", () => {
    const { pacing, waited, pass } = pacingOf();
    pacing.reclaimed("a");
    waited("a");
    pacing.reclaimed("a");
    expect(waited("a")).toBe(2);
    pass(2);
    pacing.reclaimed("a");
    expect(waited("a")).toBe(1);
  });
});
