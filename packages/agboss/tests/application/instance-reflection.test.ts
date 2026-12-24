/**
 * #1664: the reflection recorder of an instance from its start to its stop — the runs a crash left out are recorded when the next
 * instance starts, a start and a close wait for no store that hangs, and a close writes what waits before it ends.
 */
import { describe, expect, it, vi } from "vitest";
import { reflectionLifeOf } from "../../src/application/instance-reflection.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute } from "../helpers/flow.js";
import {
  ReflectingApplication,
  SupportAgent,
  SupportWorkflowStart,
} from "../reflection/fixtures/reflection.applications.js";
import { runOf, SETTINGS, visit } from "../reflection/run-facts.js";

/** Within the hours a kept run is repeated in: `recordOf` ends its runs at 09:00:05. */
const NOW = new Date("2026-01-05T10:00:00.000Z");

function instance(clocks: { business?: Date; system?: Date } = { business: NOW }) {
  const database = new InMemoryDatabase();
  const store = new InMemoryReflectionRollupRepository(database);
  const history = new InMemoryExecutionHistoryRepository(database);
  const warnings: string[] = [];
  const log = { warn: (code: string) => void warnings.push(code) };
  const reflection = new ReflectionRecorder(store, SETTINGS, log);
  const clockAt = (at: Date | undefined) => (at === undefined ? undefined : { now: () => at });
  const parts = asFixture<Parameters<typeof reflectionLifeOf>[0]>({
    reflection,
    log,
    infrastructure: {
      clock: clockAt(clocks.system ?? NOW),
      businessClock: clockAt(clocks.business),
      executionHistory: history,
      records: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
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
    await history.save(kept("lost"));

    reflectionLifeOf(parts, true);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
  });

  it("asks for the runs by the clock that stamped their ends", async () => {
    // the system's clock is years after the runs: by it nothing ended lately
    const { parts, history, totals } = instance({
      business: NOW,
      system: new Date("2030-01-01T00:00:00.000Z"),
    });
    await history.save(kept("lost"));

    reflectionLifeOf(parts, true);

    await vi.waitFor(async () => {
      expect(await totals()).toBe(1);
    });
  });

  it("reads no history when the instance does not repeat, and is nothing when it records nothing", () => {
    const { parts, history } = instance();
    const query = vi.spyOn(history, "query");

    expect(reflectionLifeOf(parts, false)).toBeDefined();
    expect(reflectionLifeOf({ ...parts, reflection: undefined }, true)).toBeUndefined();

    expect(query).not.toHaveBeenCalled();
  });

  it("says once that the history could not be read, without the error's text", async () => {
    const { parts, history, warnings } = instance();
    vi.spyOn(history, "query").mockRejectedValue(new Error("postgres://user:secret@host"));

    reflectionLifeOf(parts, true);

    await vi.waitFor(() => {
      expect(warnings).toEqual(["reflection.failed"]);
    });
  });

  it("a close writes what waits, though the history never answered", async () => {
    const { parts, history, reflection, totals } = instance();
    vi.spyOn(history, "query").mockReturnValue(new Promise(() => undefined));
    const life = reflectionLifeOf(parts, true);
    reflection.recordEnded(runOf([visit("triage", 5)]));

    await life?.close(deadline());

    expect(await totals()).toBe(1);
  });

  it("a close ends at its deadline, though the store never answers, and says what it dropped", async () => {
    const { parts, store, reflection, warnings } = instance();
    vi.spyOn(store, "recordRunDelta").mockReturnValue(new Promise(() => undefined));
    const life = reflectionLifeOf(parts, false);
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
