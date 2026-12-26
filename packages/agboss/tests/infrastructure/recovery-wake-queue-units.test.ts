import { describe, expect, it } from "vitest";
import { MAX_WAKES, WakeQueue } from "../../src/infrastructure/wake-queue.js";

const rootOf = (id: string) => ({ tenantId: "acme", rootExecutionId: id });

describe("WakeQueue", () => {
  it("reports hasReady when only told entries are queued", () => {
    const queue = new WakeQueue(() => 0);
    const entry = queue.hear(rootOf("t-1"));
    expect(entry).toMatchObject({
      isAtWork: false,
      isReady: false,
      isAskedAgain: false,
      isLastLook: false,
    });
    expect(queue.hasReady()).toBe(false);
    if (entry === undefined) return;
    queue.ready(entry);
    expect(queue.hasReady()).toBe(true);
  });

  it("ignores duplicate ready calls without advancing turn or duplicating entries", () => {
    const queue = new WakeQueue(() => 0);
    queue.wake(rootOf("a"));
    const entry = queue.hear(rootOf("a"));
    expect(entry).toBeUndefined();
    const first = queue.next();
    expect(first?.root.rootExecutionId).toBe("a");
    expect(queue.next()).toBeUndefined();

    const queue2 = new WakeQueue(() => 0);
    const told = queue2.hear(rootOf("b"));
    if (told === undefined) return;
    queue2.ready(told);
    expect(told.isReady).toBe(true);
    const turn = told.turn;
    queue2.ready(told);
    expect(told.turn).toBe(turn);
    expect(queue2.next()).toBe(told);
    expect(queue2.next()).toBeUndefined();
  });

  it("clears isLastLook on again and on a new signal", () => {
    const queue = new WakeQueue(() => 0);
    queue.wake(rootOf("a"));
    const entry = queue.next();
    if (entry === undefined) return;
    queue.rest(entry);
    expect(entry.isAtWork).toBe(false);
    expect(entry.isLastLook).toBe(true);

    queue.again(entry);
    expect(entry.isLastLook).toBe(false);
    expect(entry.isReady).toBe(true);

    const active = queue.next();
    if (active === undefined) return;
    queue.rest(active);
    expect(active.isLastLook).toBe(true);
    queue.hear(rootOf("a"));
    expect(active.isLastLook).toBe(false);
  });

  it("releases atWork on ready, rest, and over, keeping the waiting cap accurate", () => {
    const queue = new WakeQueue(() => 0);
    queue.wake(rootOf("a"));
    const entry = queue.next();
    if (entry === undefined) return;

    // ready releases isAtWork
    queue.ready(entry);
    expect(entry.isAtWork).toBe(false);

    // rest twice only decrements atWork once
    const again = queue.next();
    if (again === undefined) return;
    queue.rest(again);
    expect(again.isAtWork).toBe(false);
    queue.rest(again);
    for (let i = 0; i < MAX_WAKES - 2; i += 1) {
      expect(queue.hear(rootOf(`w-${String(i)}`))).toBeDefined();
    }
    expect(queue.hear(rootOf("fits"))).toBeDefined();
    expect(queue.hear(rootOf("overflow"))).toBeUndefined();

    // over removes entry and releases isAtWork
    const queue2 = new WakeQueue(() => 0);
    queue2.wake(rootOf("x"));
    const working = queue2.next();
    if (working === undefined) return;
    queue2.over(working);
    expect(working.isAtWork).toBe(false);
    expect(queue2.hear(rootOf("x"))).toBeDefined();
  });
});
