/**
 * #1664: the reflection recorder of an instance from its start to its stop — the runs a crash left out are recorded when the next
 * instance starts, a start and a close wait for no store that hangs, and a close writes what waits before it ends.
 */
import { describe, expect, it, vi } from "vitest";
import { reflectionLifeOf, repeatedOf } from "../../src/application/instance-reflection.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { ms } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute } from "../helpers/flow.js";
import {
  ReflectingApplication,
  SupportAgent,
  SupportWorkflowStart,
} from "../reflection/fixtures/reflection.applications.js";
import { runOf, SETTINGS, visit } from "../reflection/run-facts.js";

/** The one `recordOf` writes the runs of. */
const APPLICATION = "desk-application";
/** Within the hours a kept run is repeated in: `recordOf` ends its runs at 09:00:05. */
const NOW = new Date("2026-01-05T10:00:00.000Z");

function instance(
  clocks: { business?: Date; system?: Date } = { business: NOW },
  pauses: readonly object[] = [],
  sleep: (delay: number, signal: AbortSignal) => Promise<void> = () => new Promise(() => undefined),
) {
  const database = new InMemoryDatabase();
  const store = new InMemoryReflectionRollupRepository(database);
  const history = new InMemoryExecutionHistoryRepository(database);
  const warnings: string[] = [];
  const log = { warn: (code: string) => void warnings.push(code) };
  const reflection = new ReflectionRecorder(store, SETTINGS, log);
  const clock = (at: Date) => ({
    now: () => at,
    sleep: (delay: number, signal: AbortSignal) => sleep(delay, signal),
  });
  const clockAt = (at: Date | undefined) => (at === undefined ? undefined : clock(at));
  const parts = asFixture<Parameters<typeof reflectionLifeOf>[0]>({
    reflection,
    log,
    infrastructure: {
      clock: clockAt(clocks.system ?? NOW),
      businessClock: clockAt(clocks.business),
      executionHistory: history,
      records: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
      pausedExecutions: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve(pauses) },
    },
  });
  const totals = async () =>
    (await store.queryBuckets({ scope: "primary" })).reduce((sum, one) => sum + one.totalRuns, 0);
  return { parts, store, history, reflection, warnings, totals };
}

const kept = (id: string) => recordOf(id, { steps: [visit("triage", 10)] });
const deadline = () => new AbortController().signal;

describe("an instance's reflection recorder (#1664)", () => {
  it("records the run a crash left out when the instance starts", async () => {
    const { parts, history, totals } = instance();
    const record = kept("lost");
    const threadOwner = vi.spyOn(parts.infrastructure.records, "threadOwner");
    await history.save(record);

    reflectionLifeOf(parts, APPLICATION);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
    expect(threadOwner).toHaveBeenCalledWith(
      record.workflow.name,
      record.tenantId,
      record.threadId,
    );
  });

  it("repeats no run another application kept on the store", async () => {
    const { parts, history, totals } = instance();
    const application = { name: "billing-application", version: "1.0.0", instanceId: "b-1" };
    await history.save({ ...kept("another's"), application });
    await history.save(kept("own"));

    reflectionLifeOf(parts, APPLICATION);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
  });

  it("counts the pauses of the run a crash left out, by what the pause store keeps of them", async () => {
    const askedAt = new Date("2026-01-05T09:00:02.000Z");
    const pause = { tenantId: "acme", rootExecutionId: "lost", pauseId: "p", askedAt };
    const { parts, store, history } = instance({ business: NOW }, [
      { ...pause, resolution: PauseResolution.Replied, resolvedAt: askedAt },
    ]);
    await history.save(kept("lost"));

    reflectionLifeOf(parts, APPLICATION);

    await vi.waitFor(async () => {
      expect(await store.queryBuckets({ scope: "primary" })).toMatchObject([
        { totalRuns: 1, pausesOpened: 1, pausesClosed: 1 },
      ]);
    });
  });

  it("leaves a run that ended just now to the instance it ended on, and records it once the window is over", async () => {
    let wake = (): void => undefined;
    const slept: number[] = [];
    const { parts, history, reflection, totals } = instance({ business: NOW }, [], (delay) => {
      slept.push(delay);
      return new Promise((resolve) => {
        wake = resolve;
      });
    });
    await history.save({ ...kept("live"), endedAt: "2026-01-05T09:59:00.000Z" });
    await history.save({ ...kept("lost"), endedAt: "2026-01-05T09:59:00.000Z" });

    reflectionLifeOf(parts, APPLICATION);
    await vi.waitFor(() => {
      expect(slept).toEqual([SETTINGS.repeatAfterMs]);
    });
    expect(await totals()).toBe(0);
    reflection.recordEnded(runOf([visit("triage", 5)], { executionId: "live" }));
    wake();

    await vi.waitFor(async () => {
      expect(await totals()).toBe(2);
    });
  });

  it("a close ends the wait for the runs it left", async () => {
    let isOver = false;
    const { parts, history, totals } = instance({ business: NOW }, [], (_delay, signal) => {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          isOver = true;
          resolve();
        });
      });
    });
    const query = vi.spyOn(history, "query");
    await history.save({ ...kept("live"), endedAt: "2026-01-05T09:59:00.000Z" });
    const life = reflectionLifeOf(parts, APPLICATION);
    await vi.waitFor(() => {
      expect(query).toHaveBeenCalled();
    });

    await life?.close(deadline());
    await vi.waitFor(() => {
      expect(isOver).toBe(true);
    });

    expect(await totals()).toBe(0);
  });

  it("asks for the runs by the clock that stamped their ends", async () => {
    // the system's clock is years after the runs: by it nothing ended lately
    const { parts, history, totals } = instance({
      business: NOW,
      system: new Date("2030-01-01T00:00:00.000Z"),
    });
    await history.save(kept("lost"));

    reflectionLifeOf(parts, APPLICATION);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
  });

  it("reads no history when the instance does not repeat, and is nothing when it records nothing", async () => {
    const { parts, history } = instance();
    const query = vi.spyOn(history, "query");
    const control = instance();
    const controlQuery = vi.spyOn(control.history, "query");

    expect(reflectionLifeOf(parts, undefined)).toBeDefined();
    expect(reflectionLifeOf({ ...parts, reflection: undefined }, APPLICATION)).toBeUndefined();
    reflectionLifeOf(control.parts, APPLICATION);

    await vi.waitFor(() => {
      expect(controlQuery).toHaveBeenCalled();
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("says once that the history could not be read, without the error's text", async () => {
    const { parts, history } = instance();
    const logged: { code: string; text: string }[] = [];
    const loggingParts = {
      ...parts,
      log: asFixture<Parameters<typeof reflectionLifeOf>[0]["log"]>({
        warn: (code: string, text: string) => void logged.push({ code, text }),
      }),
    };
    vi.spyOn(history, "query").mockRejectedValue(new Error("postgres://user:secret@host"));

    reflectionLifeOf(loggingParts, APPLICATION);

    await vi.waitFor(() => {
      expect(logged).toEqual([
        {
          code: "reflection.failed",
          text: "the kept runs could not be recorded again: the next start tries",
        },
      ]);
    });
  });

  it("still counts a run when reading its pauses rejects, and uses now when endedAt is missing", async () => {
    const { parts, store, history, warnings, totals } = instance({ business: NOW });
    const failingParts = asFixture<Parameters<typeof reflectionLifeOf>[0]>({
      ...parts,
      infrastructure: {
        ...parts.infrastructure,
        pausedExecutions: {
          findAllByTenantIdAndRootExecutionId: () => Promise.reject(new Error("pause db down")),
        },
      },
    });
    await history.save(kept("no-pauses"));

    reflectionLifeOf(failingParts, APPLICATION);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
    expect(await store.queryBuckets({ scope: "primary" })).toMatchObject([
      { totalRuns: 1, pausesOpened: 0, pausesClosed: 0 },
    ]);
    // A failed pause read falls back to an empty list and logs no reflection.failed warning
    expect(warnings).toEqual([]);

    const askedAt = new Date("2026-01-05T09:00:02.000Z");
    const openPause = { tenantId: "acme", rootExecutionId: "no-end", pauseId: "p-open", askedAt };
    const noEnd = instance({ business: NOW }, [openPause]);
    await noEnd.history.save({ ...kept("no-end"), endedAt: undefined });

    reflectionLifeOf(noEnd.parts, APPLICATION);

    await vi.waitFor(async () => {
      const buckets = await noEnd.store.queryBuckets({ scope: "primary" });
      expect(buckets.some((b) => b.pausesClosed === 1 && b.bucketStartMs === NOW.getTime())).toBe(
        true,
      );
    });

    const endedAt = "2026-01-05T07:00:00.000Z";
    const withEndPause = {
      tenantId: "acme",
      rootExecutionId: "with-end",
      pauseId: "p-end",
      askedAt,
    };
    const withEnd = instance({ business: NOW }, [withEndPause]);
    await withEnd.history.save({ ...kept("with-end"), endedAt });

    reflectionLifeOf(withEnd.parts, APPLICATION);

    await vi.waitFor(async () => {
      const buckets = await withEnd.store.queryBuckets({ scope: "primary" });
      expect(
        buckets.some((b) => b.pausesClosed === 1 && b.bucketStartMs === Date.parse(endedAt)),
      ).toBe(true);
    });
  });

  it("skips querying history when closed before repeat-ended finishes loading", async () => {
    const { parts, history } = instance();
    const query = vi.spyOn(history, "query");
    const control = instance();
    const controlQuery = vi.spyOn(control.history, "query");
    const life = reflectionLifeOf(parts, APPLICATION);
    await life?.close(deadline());
    reflectionLifeOf(control.parts, APPLICATION);
    await vi.waitFor(() => {
      expect(controlQuery).toHaveBeenCalled();
    });
    expect(query).not.toHaveBeenCalled();
  });

  it("repeatedOf returns the application name only when executionRecordRetention is set", () => {
    expect(repeatedOf({ name: "desk", executionRecordRetention: undefined })).toBeUndefined();
    expect(repeatedOf({ name: "desk", executionRecordRetention: ms(1000) })).toBe("desk");
  });

  it("a close writes what waits, though the history never answered", async () => {
    const { parts, history, reflection, totals } = instance();
    vi.spyOn(history, "query").mockReturnValue(new Promise(() => undefined));
    const life = reflectionLifeOf(parts, APPLICATION);
    reflection.recordEnded(runOf([visit("triage", 5)]));

    await life?.close(deadline());

    expect(await totals()).toBe(1);
  });

  it("a close ends at its deadline, though the store never answers, and says what it dropped", async () => {
    const { parts, store, reflection, warnings } = instance();
    vi.spyOn(store, "recordRunDelta").mockReturnValue(new Promise(() => undefined));
    const life = reflectionLifeOf(parts, undefined);
    reflection.recordEnded(runOf([visit("triage", 5)], { executionId: "run-1" }));
    reflection.recordEnded(runOf([visit("triage", 5)], { executionId: "run-2" }));

    await life?.close(AbortSignal.abort());

    expect(warnings).toEqual(["reflection.dropped"]);
  });
});

describe("the close of an application (#1664)", () => {
  testWith(ReflectingApplication)(
    "waits for the rollup of the run that just ended",
    async ({ app, mockModel }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));
      await app.ready();
      const store = app.resolve(ReflectionRollupRepository);
      const write = store.recordRunDelta.bind(store);
      let goOn = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      const order: string[] = [];
      vi.spyOn(store, "recordRunDelta").mockImplementation(async (...given) => {
        await gate;
        await write(...given);
        order.push("written");
      });
      await execute(app, SupportWorkflowStart, { text: "hi" });

      const closed = app.close().then(() => void order.push("closed"));
      // the close has nothing else to wait for: without the flush it ends in these turns
      for (let turn = 0; turn < 50; turn += 1) await new Promise(setImmediate);
      expect(order).toEqual([]);
      goOn();
      await closed;

      expect(order).toEqual(["written", "closed"]);
    },
  );
});
