/** #1664 (r4): a pause is counted when it opens, when it is found stalled and when it closes — each once, whoever tells of it again. */
import { describe, expect, it, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { PauseResolution, PauseStatus } from "../../src/infrastructure/pause-record.js";
import { pauseMomentsOf, type PauseMoments } from "../../src/reflection/pause-events.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { days, hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { runOf, SETTINGS, visit } from "./run-facts.js";

const ASKED = new Date("2026-12-23T10:05:00.000Z");
const later = (ms: number): Date => new Date(ASKED.getTime() + ms);

const SLICE = {
  tenantId: "acme",
  workflow: "support",
  buildId: "build-1",
  profile: "default",
  isShadowDryRun: false,
};

const pauseOf = (more: Partial<PauseMoments> = {}): PauseMoments => ({
  tenantId: "acme",
  rootExecutionId: "run-1",
  pauseId: "the-right-to-answer",
  askedAt: ASKED,
  ...more,
});

function world() {
  const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  const warnings: string[] = [];
  const recorder = new ReflectionRecorder(store, SETTINGS, {
    warn: (code) => void warnings.push(code),
  });
  const tell = async (pause: PauseMoments, now = ASKED) => {
    recorder.recordPause(pause, now, () => Promise.resolve(SLICE));
    await recorder.flush();
  };
  const buckets = async () =>
    (await store.queryBuckets({ scope: "primary" })).map((one) => ({
      at: new Date(one.bucketStartMs).toISOString().slice(0, 13),
      opened: one.pausesOpened,
      closed: one.pausesClosed,
      stalled: one.stalledPauseRuns,
      cohort: one.pauseCohortRuns,
    }));
  return { store, recorder, warnings, tell, buckets };
}

describe("a pause's events (#1664)", () => {
  it("counts it open in the hour it was asked, and closed in the hour it closed", async () => {
    const { store, tell, buckets } = world();

    await tell(pauseOf());
    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 1, closed: 0, stalled: 0, cohort: 1 },
    ]);

    await tell(pauseOf({ closedAt: later(hours(3)) }));
    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 1, closed: 0, stalled: 0, cohort: 1 },
      { at: "2026-12-23T13", opened: 0, closed: 1, stalled: 0, cohort: 0 },
    ]);
    // no run ended
    expect(
      (await store.queryBuckets({ scope: "primary" })).every((one) => one.totalRuns === 0),
    ).toBe(true);
  });

  it("counts each event once however often it is told, by one instance or two", async () => {
    const { store, tell, buckets } = world();
    const other = new ReflectionRecorder(store, SETTINGS, { warn: () => undefined });

    for (let time = 0; time < 3; time += 1) {
      await tell(pauseOf({ stalledAt: later(hours(1)), closedAt: later(hours(1)) }));
      other.recordPause(pauseOf(), ASKED, () => Promise.resolve(SLICE));
      await other.flush();
    }

    // stalled in the hour it was asked, whenever that was found
    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 1, closed: 0, stalled: 1, cohort: 1 },
      { at: "2026-12-23T11", opened: 0, closed: 1, stalled: 0, cohort: 0 },
    ]);
  });

  it("counts a run once among those that asked in an hour, and once as stalled, however many of its pauses wait (#1665)", async () => {
    const { tell, buckets } = world();
    const later3 = later(hours(3));
    for (const [pauseId, askedAt] of [
      ["one", ASKED],
      ["two", ASKED],
      ["three", later3],
    ] as const)
      await tell(pauseOf({ pauseId, askedAt, stalledAt: later(hours(24)) }), later3);
    await tell(pauseOf({ rootExecutionId: "run-2", pauseId: "of another" }));

    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 3, closed: 0, stalled: 1, cohort: 2 },
      { at: "2026-12-23T13", opened: 1, closed: 0, stalled: 0, cohort: 1 },
    ]);
  });

  it("counts a run that never asked in the hour it ended, and one that did only in the hour it asked (#1665)", async () => {
    const { recorder, tell, buckets } = world();
    await tell(pauseOf());
    const ended = { endedAt: later(hours(2)) };
    const closed = pauseOf({ closedAt: later(hours(1)) });

    recorder.recordEnded(runOf([], ended), () => Promise.resolve({ pauseMoments: [closed] }));
    recorder.recordEnded(runOf([], { ...ended, executionId: "run-2" }), () =>
      Promise.resolve({ pauseMoments: [] }),
    );
    recorder.recordEnded(runOf([], { ...ended, executionId: "run-3" }));
    await recorder.flush();

    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 1, closed: 0, stalled: 0, cohort: 1 },
      { at: "2026-12-23T11", opened: 0, closed: 1, stalled: 0, cohort: 0 },
      { at: "2026-12-23T12", opened: 0, closed: 0, stalled: 0, cohort: 2 },
    ]);
  });

  it("counts the opening a crash lost when it hears of the stall or the close: never more closed than opened", async () => {
    const { tell, buckets } = world();

    await tell(pauseOf({ closedAt: ASKED }));
    await tell(pauseOf({ pauseId: "another", stalledAt: ASKED }));

    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 2, closed: 1, stalled: 1, cohort: 1 },
    ]);
  });

  it("counts a pause that waited for weeks once: the row that says so lives as long as its counter", async () => {
    const { store, tell, buckets } = world();
    await tell(pauseOf());

    const closedAt = later(days(20));
    await store.deleteExpiredBefore(closedAt, 100);
    await tell(pauseOf({ closedAt }), closedAt);

    expect(await buckets()).toMatchObject([
      { opened: 1, closed: 0 },
      { opened: 0, closed: 1 },
    ]);
  });

  it("does not count an event again whose counter has expired", async () => {
    const { store, tell, buckets } = world();
    await tell(pauseOf());

    const closedAt = later(SETTINGS.rollupTtlMs + days(10));
    await store.deleteExpiredBefore(closedAt, 100);
    await tell(pauseOf({ closedAt }), closedAt);

    expect(await buckets()).toMatchObject([{ opened: 0, closed: 1 }]);
  });

  it("never gives the store the pause's id: it is the right to answer it", async () => {
    const { store, tell } = world();
    const write = vi.spyOn(store, "recordRunDelta");

    await tell(pauseOf({ closedAt: ASKED, stalledAt: ASKED }));

    expect(write).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(write.mock.calls)).not.toContain("the-right-to-answer");
  });

  it("a name no store may key by is refused with a warning, and a failed read of the run is one too", async () => {
    const { recorder, warnings, buckets } = world();

    recorder.recordPause(pauseOf(), ASKED, () =>
      Promise.resolve({ ...SLICE, workflow: "__proto__" }),
    );
    recorder.recordPause(pauseOf(), ASKED, () => Promise.reject(new Error("secret")));
    await recorder.flush();

    expect(warnings).toEqual(["reflection.refused", "reflection.failed"]);
    expect(await buckets()).toEqual([]);
  });

  it("an ended run counts the pauses whose events were lost, and none that was counted", async () => {
    const { recorder, tell, buckets } = world();
    await tell(pauseOf());
    const run = runOf([visit("clerk", 5)]);

    recorder.recordEnded(run, () =>
      Promise.resolve({
        pauseMoments: [pauseOf({ closedAt: ASKED }), pauseOf({ pauseId: "lost", closedAt: ASKED })],
      }),
    );
    await recorder.flush();

    expect(await buckets()).toEqual([
      { at: "2026-12-23T10", opened: 2, closed: 2, stalled: 0, cohort: 1 },
    ]);
  });
});

describe("the pauses of an experiment's runs (#1665)", () => {
  it("counts a pause for the arm of its run while it waits, when it closes, and once the run has ended", async () => {
    const store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
    const arms: Readonly<Record<string, string>> = { "run-1": "v1", "run-2": "control" };
    const recorder = new ReflectionRecorder(
      store,
      SETTINGS,
      { warn: () => undefined },
      undefined,
      ({ executionId }) =>
        Promise.resolve({ experimentId: "exp-1", variantId: arms[executionId] ?? "" }),
    );
    const armsOf = async () =>
      (await store.queryBuckets({ experimentId: "exp-1", scope: "include-canaries" }))
        .map(({ variantId, pausesOpened, pausesClosed }) => [variantId, pausesOpened, pausesClosed])
        .sort();
    const ofControl = pauseOf({ rootExecutionId: "run-2", pauseId: "of-control" });

    recorder.recordPause(pauseOf(), ASKED, () => Promise.resolve(SLICE));
    recorder.recordPause(ofControl, ASKED, () => Promise.resolve(SLICE));
    await recorder.flush();
    expect(await armsOf()).toEqual([
      ["control", 1, 0],
      ["v1", 1, 0],
    ]);

    const closed = pauseOf({ closedAt: ASKED });
    recorder.recordPause(closed, ASKED, () => Promise.resolve(SLICE));
    recorder.recordEnded(runOf([visit("clerk", 5)], { executionId: "run-1" }), () =>
      Promise.resolve({ pauseMoments: [closed] }),
    );
    await recorder.flush();
    expect(await armsOf()).toEqual([
      ["control", 1, 0],
      ["v1", 1, 1],
    ]);
  });
});

describe("the pauses of a tree as events (#1664)", () => {
  const stored = (more: object = {}) =>
    asFixture<Parameters<typeof pauseMomentsOf>[0][number]>({
      tenantId: "acme",
      rootExecutionId: "run-1",
      pauseId: "p",
      status: PauseStatus.Taken,
      resolution: PauseResolution.Replied,
      askedAt: ASKED,
      resolvedAt: later(5),
      ...more,
    });
  const ENDED = later(9);

  it("closes a pause when it was resolved, and one still open with its run", () => {
    const waiting = { status: PauseStatus.Pending, resolution: undefined, resolvedAt: undefined };

    expect(pauseMomentsOf([stored(), stored({ pauseId: "q", ...waiting })], ENDED)).toEqual([
      pauseOf({ pauseId: "p", closedAt: later(5) }),
      pauseOf({ pauseId: "q", closedAt: ENDED }),
    ]);
  });

  it("leaves out a pause its channel decided at once: nobody waited", () => {
    expect(pauseMomentsOf([stored({ resolution: PauseResolution.Decided })], ENDED)).toEqual([]);
  });
});
