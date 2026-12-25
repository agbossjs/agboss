/** #1664: a process that died between a run's end and its rollup loses no run: the next start hands the kept runs over again. */
import { describe, expect, it, vi } from "vitest";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { factsOfRecord } from "../../src/reflection/record-facts.js";
import { repeatEndedRuns, repeatRuns, REPEATED_FOR } from "../../src/reflection/repeat-ended.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { hours, minutes } from "../../src/units/index.js";
import { recordNow, SETTINGS, visit } from "./run-facts.js";

const ENDED = new Date("2026-01-05T09:00:05.000Z");
const after = (ms: number): Date => new Date(ENDED.getTime() + ms);

function world() {
  const database = new InMemoryDatabase();
  const store = new InMemoryReflectionRollupRepository(database);
  const history = new InMemoryExecutionHistoryRepository(database);
  const recorder = new ReflectionRecorder(store, SETTINGS, { warn: () => undefined });
  const partsAt = (now: Date, repeatAfterMs: number, signal: AbortSignal) => ({
    ...{ history, recorder, now, repeatAfterMs, signal },
    application: "desk-application",
    lateOf: () => () => Promise.resolve({ ownerId: "ann" }),
  });
  const repeat = async (now: Date, signal = new AbortController().signal) =>
    (await repeatEndedRuns(partsAt(now, 0, signal))).repeated;
  const totals = async () =>
    (await store.queryBuckets({ scope: "primary" })).reduce((sum, one) => sum + one.totalRuns, 0);
  return { store, history, recorder, partsAt, repeat, totals };
}

const kept = (id: string, more: Parameters<typeof recordOf>[1] = {}) =>
  recordOf(id, { steps: [visit("triage", 10)], ...more });

describe("the kept runs an instance records again when it starts (#1664)", () => {
  it("counts the run a crash left out, and the counted one not twice", async () => {
    const { store, history, recorder, repeat, totals } = world();
    const counted = kept("counted");
    await history.save(counted);
    await history.save(kept("lost"));
    await recordNow(recorder, factsOfRecord(counted, { buildId: "b", profile: "p" }));
    expect(await totals()).toBe(1);

    expect(await repeat(after(1000))).toBe(2);
    expect(await totals()).toBe(2);
    await repeat(after(2000));
    expect(await totals()).toBe(2);
    expect((await store.queryBuckets({ scope: "primary" }))[0]?.nodes.triage?.visits).toBe(2);
  });

  it("leaves a run that rests, a compacted one, and one the store may have forgotten that it counted", async () => {
    const { history, repeat, totals } = world();
    await history.save(kept("rests", { status: ExecutionHistoryStatus.Paused }));
    await history.save(kept("compacted", { payloadCompacted: true }));

    expect(await repeat(after(1000))).toBe(0);
    await history.save(kept("old"));
    expect(await repeat(after(REPEATED_FOR + 1000))).toBe(0);
    expect(REPEATED_FOR).toBe(hours(47));
    expect(await totals()).toBe(0);
  });

  it("leaves the runs another application on the same store recorded: it may count none, or count them otherwise", async () => {
    const { history, repeat, totals } = world();
    const application = { name: "billing-application", version: "1.0.0", instanceId: "b-1" };
    await history.save(kept("another's", { application }));
    await history.save(kept("own"));

    expect(await repeat(after(1000))).toBe(1);
    expect(await totals()).toBe(1);
  });

  it("a close that stops it drops no rollup of a run that ended meanwhile", async () => {
    const { history, recorder, repeat, totals } = world();
    await history.save(kept("kept"));
    recorder.recordEnded(factsOfRecord(kept("live"), { buildId: "b", profile: "p" }));

    expect(await repeat(after(1000), AbortSignal.abort())).toBe(0);
    await recorder.flush();

    expect(recorder.droppedRollups).toBe(0);
    expect(await totals()).toBe(1);
  });

  it("a close while a page is written waits no longer, and leaves the page to the close's own flush", async () => {
    const { store, history, recorder, repeat, totals } = world();
    await history.save(kept("kept"));
    const closing = new AbortController();
    const write = store.recordRunDelta.bind(store);
    let goOn = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    vi.spyOn(store, "recordRunDelta").mockImplementation(async (...given) => {
      closing.abort();
      await gate;
      return write(...given);
    });

    expect(await repeat(after(1000), closing.signal)).toBe(1);
    goOn();
    await recorder.flush();

    expect(recorder.droppedRollups).toBe(0);
    expect(await totals()).toBe(1);
  });

  it("goes through every page, and stops at the instance's close", async () => {
    const { history, repeat, totals } = world();
    for (let at = 0; at < 201; at += 1) await history.save(kept(`run-${String(at)}`));

    expect(await repeat(after(1000), AbortSignal.abort())).toBe(0);
    expect(await repeat(after(1000))).toBe(201);
    expect(await totals()).toBe(201);
  });

  it("leaves a run that ended within the window to its own instance, and records it later when that one died", async () => {
    const { history, partsAt, totals } = world();
    const signal = new AbortController().signal;
    await history.save(kept("just"));
    await history.save(kept("before", { endedAt: "2026-01-05T09:00:04.999Z" }));

    const first = await repeatEndedRuns(partsAt(after(minutes(10) - 1), minutes(10), signal));

    expect(first).toEqual({ repeated: 1, tooRecent: [{ tenantId: "acme", executionId: "just" }] });
    expect(await totals()).toBe(1);
    expect(await repeatRuns(partsAt(after(minutes(20)), 0, signal), first.tooRecent)).toBe(1);
    expect(await totals()).toBe(2);
  });

  it("records none of the runs it left that are gone or stripped meanwhile, and none after the close", async () => {
    const { history, partsAt, totals } = world();
    await history.save(kept("compacted", { payloadCompacted: true }));
    await history.save(kept("kept"));
    const keyOf = (executionId: string) => ({ tenantId: "acme", executionId });
    const at = (signal: AbortSignal) => partsAt(after(1000), 0, signal);

    const open = new AbortController().signal;
    expect(await repeatRuns(at(open), [keyOf("gone"), keyOf("compacted")])).toBe(0);
    expect(await repeatRuns(at(AbortSignal.abort()), [keyOf("kept")])).toBe(0);
    expect(await totals()).toBe(0);
  });
});
