/** #1665: one instance of the cluster monitors the experiments at a time, and another takes over from one that stopped or died. */
import { beforeEach, describe, expect, it } from "vitest";
import { ExperimentWatch, isLookedAt } from "../../src/application/experiment-watch.js";
import type { MonitorReport } from "../../src/experiments/experiment-monitor.js";
import { emptyReport } from "../../src/experiments/monitor-report.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { slotsOf } from "../experiments/simulated-cluster.js";

const cluster = () => {
  const clock = new VirtualClock();
  const startedAt = clock.now().getTime();
  const second = () => (clock.now().getTime() - startedAt) / 1000;
  const database = new InMemoryDatabase();
  const looks: string[] = [];
  const said: string[] = [];
  const codes: string[] = [];
  const outcomes: string[] = [];
  const next: { report: (instanceId: string) => Promise<MonitorReport> } = {
    report: () => Promise.resolve(emptyReport()),
  };
  const watch = (
    instanceId: string,
    isReserve = false,
    rateLimits = slotsOf(instanceId, clock, database),
  ) =>
    new ExperimentWatch({
      ...{ rateLimits, clock, isReserve },
      onLooked: (outcome) => {
        outcomes.push(outcome);
      },
      log: {
        warn: (code, text) => {
          codes.push(code);
          said.push(text);
        },
      },
      monitor: {
        tick: () => {
          looks.push(`${instanceId}@${String(second())}`);
          return next.report(instanceId);
        },
      },
    });
  /** The loops tick every five seconds until `untilSecond`. */
  const pass = async (watches: readonly ExperimentWatch[], untilSecond: number) => {
    while (second() <= untilSecond) {
      for (const one of watches) await one.run();
      await clock.advance(seconds(5));
    }
  };
  const rateLimits = slotsOf("x", clock, database);
  return {
    clock,
    database,
    looks,
    said,
    codes,
    outcomes,
    next,
    watch,
    pass,
    isWatched: () => isLookedAt(rateLimits),
  };
};

let w: ReturnType<typeof cluster>;
beforeEach(() => {
  w = cluster();
});

describe("ExperimentWatch (#1665)", () => {
  it("looks at once and every thirty seconds, one instance of two", async () => {
    await w.pass([w.watch("a"), w.watch("b")], 90);
    expect(w.looks).toEqual(["a@0", "a@30", "a@60", "a@90"]);
  });

  it("an instance that stops hands over at the next try of another", async () => {
    const [a, b] = [w.watch("a"), w.watch("b")];
    await w.pass([a, b], 30);
    await a.settled();
    await w.pass([b], 60);
    expect(w.looks).toEqual(["a@0", "a@30", "b@60"]);
  });

  it("an instance that dies is replaced within two minutes of its last look", async () => {
    const [a, b] = [w.watch("a"), w.watch("b")];
    await w.pass([a, b], 30);
    await w.pass([b], 200);
    expect(w.looks[2]).toBe("b@120");
  });

  it("a canary looks only while nobody else does, and gives way to the first other that comes", async () => {
    const [canary, other] = [w.watch("canary", true), w.watch("other")];
    await w.pass([canary, other], 60);
    expect(w.looks).toEqual(["canary@0", "other@30", "other@60"]);

    await other.settled();
    await w.pass([canary], 270);
    expect(w.looks.slice(3)).toEqual(["canary@150", "canary@240"]);
    const back = w.watch("back");
    await w.pass([canary, back], 300);
    expect(w.looks.slice(5)).toEqual(["back@275"]);
  });

  it("a slow look delays no tick, is not begun twice and keeps the slot; the stop waits for it", async () => {
    let end: (report: MonitorReport) => void = () => undefined;
    w.next.report = () => new Promise((resolve) => (end = resolve));
    const [a, b] = [w.watch("a"), w.watch("b")];
    await w.pass([a, b], 300);
    expect(w.looks).toEqual(["a@0"]);

    let isStopped = false;
    const stopped = a.settled().then(() => (isStopped = true));
    await Promise.resolve();
    expect(isStopped).toBe(false);
    end(emptyReport());
    await stopped;
    w.next.report = () => Promise.resolve(emptyReport());
    await w.pass([b], 330);
    expect(w.looks).toEqual(["a@0", "b@330"]);
  });

  it("whether somebody looks is told by looks that ended, without taking the slot", async () => {
    expect(await w.isWatched()).toBe(false);
    w.next.report = () => Promise.reject(new Error("the store is down"));
    const a = w.watch("a");
    await w.pass([a], 0);
    await a.settled();
    expect(await w.isWatched()).toBe(false);
    expect(w.said).toEqual([expect.stringContaining("the store is down")]);

    w.next.report = () => Promise.resolve(emptyReport());
    // it stood aside for one turn
    await w.pass([a], 60);
    expect(w.looks).toEqual(["a@0", "a@60"]);
    await a.settled();
    expect(await w.isWatched()).toBe(true);
    await w.clock.advance(seconds(90));
    expect(await w.isWatched()).toBe(false);
  });

  it("an instance whose look fails leaves the slot to one that can look, and says that nobody watched", async () => {
    w.next.report = (instanceId) =>
      instanceId === "b" ? Promise.resolve(emptyReport()) : Promise.reject(new Error("no store"));
    await w.pass([w.watch("a"), w.watch("b")], 120);
    expect(w.looks.filter((look) => look.startsWith("a"))).toEqual(["a@0"]);
    expect(w.looks).toContain("b@30");
    expect(w.outcomes.filter((outcome) => outcome === "failed")).toHaveLength(1);
    expect(w.said).toEqual([
      "the experiments could not be looked at, their guardrails are not watched until an instance can: Error: no store",
    ]);
    expect(w.codes).toEqual(["experiment.unwatched"]);
  });

  it("an instance that fails alone tries again every other turn", async () => {
    w.next.report = () => Promise.reject(new Error("no store"));
    await w.pass([w.watch("a")], 130);
    expect(w.looks).toEqual(["a@0", "a@60", "a@120"]);
    expect(w.said).toHaveLength(3);
  });

  it("a canary whose look fails or hangs keeps no returning primary out", async () => {
    w.next.report = (instanceId) =>
      instanceId === "canary"
        ? Promise.reject(new Error("new code"))
        : Promise.resolve(emptyReport());
    const canary = w.watch("canary", true);
    await w.pass([canary], 0);
    await w.pass([canary, w.watch("primary")], 40);
    expect(w.looks).toEqual(["canary@0", "primary@5", "primary@35"]);
  });

  it("a canary whose look never ends loses the slot when it runs out", async () => {
    w.next.report = (instanceId) =>
      instanceId === "canary"
        ? new Promise<MonitorReport>(() => undefined)
        : Promise.resolve(emptyReport());
    const canary = w.watch("canary", true);
    await w.pass([canary], 0);
    await w.pass([canary, w.watch("primary")], 100);
    expect(w.looks).toEqual(["canary@0", "primary@95"]);
  });

  it("a slot that cannot be given back runs out: the failed look ends nothing else", async () => {
    const rateLimits = slotsOf("a", w.clock, w.database);
    w.next.report = () => Promise.reject(new Error("no store"));
    rateLimits.release = () => Promise.reject(new Error("no store either"));
    const a = w.watch("a", false, rateLimits);
    await w.pass([a], 5);
    await a.settled();
    expect(w.outcomes).toEqual(["failed"]);
    w.next.report = () => Promise.resolve(emptyReport());
    await w.pass([w.watch("b")], 100);
    expect(w.looks).toEqual(["a@0", "b@100"]);
  });

  it("says each thing once until it is over, and every abort", async () => {
    const at = { experimentId: "e", variantId: "v" };
    const report = {
      ...emptyReport(),
      ...{ unknown: [{ ...at, missingRuns: 3 }], withoutControl: [at], stale: ["e"] },
      ...{ failed: [{ ...at, message: "no" }], aborted: [{ ...at, reasons: ["spend"] }] },
    };
    w.next.report = () => Promise.resolve(report);
    const a = w.watch("a");
    await w.pass([a], 60);
    await a.settled();
    expect(w.said.filter((text) => text.includes("was aborted"))).toHaveLength(3);
    expect(w.said.filter((text) => !text.includes("was aborted"))).toHaveLength(4);
  });

  it("says what each thing is, by its code and who it is about", async () => {
    const at = { experimentId: "e", variantId: "v" };
    w.next.report = () =>
      Promise.resolve({
        ...emptyReport(),
        aborted: [{ ...at, reasons: ["spend", "errors"] }],
        withdrawn: [at],
        failed: [
          { experimentId: "e", message: "no store" },
          { ...at, message: "no rollups" },
        ],
        ...{ unknown: [{ ...at, missingRuns: 3 }], withoutControl: [at], stale: ["e"] },
      });
    await w.pass([w.watch("a")], 0);
    expect(w.codes.map((code, index) => [code, w.said[index]])).toEqual([
      ["experiment.aborted", "variant v of experiment e was aborted: spend, errors"],
      [
        "experiment.not-ready",
        "variant v of experiment e is not ready to promote any more: its figures do not carry it",
      ],
      ["experiment.monitor", "experiment e could not be judged: no store"],
      ["experiment.monitor", "experiment e, variant v could not be judged: no rollups"],
      [
        "experiment.monitor",
        "runs of variant v (experiment e) ended and no rollup counts them: they count as failed when a promotion is weighed",
      ],
      [
        "experiment.monitor",
        "variant v (experiment e) has runs in hours control has none of: it is not promoted on them",
      ],
      ["experiment.monitor", "experiment e is past its maxDuration: end it with promote or abort"],
    ]);
    expect(w.outcomes).toEqual(["done"]);
  });

  it("tells one thing of two experiments, two variants or two causes apart: each is said when it comes", async () => {
    const first = { experimentId: "e", variantId: "v" };
    const others = [
      { experimentId: "f", variantId: "v" },
      { experimentId: "e", variantId: "w" },
    ];
    const reportOf = (at: typeof first, message: string) => ({
      ...emptyReport(),
      ...{ failed: [{ ...at, message }], unknown: [{ ...at, missingRuns: 1 }] },
      ...{ withoutControl: [at], stale: [at.experimentId] },
    });
    const reports = [
      reportOf(first, "no"),
      ...others.map((at) => reportOf(at, "no")),
      { ...emptyReport(), failed: [{ experimentId: "e", message: "no" }] },
      { ...emptyReport(), failed: [{ experimentId: "e", message: "neither" }] },
      { ...emptyReport(), stale: ["failed/e//neither", "e"] },
    ];
    const counts: number[] = [];
    const a = w.watch("a");
    for (const [index, report] of reports.entries()) {
      w.next.report = () => Promise.resolve(report);
      const before = w.said.length;
      await w.pass([a], index * 30);
      await a.settled();
      counts.push(w.said.length - before);
    }
    expect(counts).toEqual([4, 4, 4, 1, 1, 2]);
  });

  it("is a look of the timers named for what it looks at, and needs nobody to tell how it ended", async () => {
    const rateLimits = slotsOf("a", w.clock, w.database);
    const counted: string[] = [];
    const watch = new ExperimentWatch({
      rateLimits: {
        acquire: (...call) => rateLimits.acquire(...call),
        renew: (...call) => rateLimits.renew(...call),
        release: (...call) => rateLimits.release(...call),
        addToWindow: (...call) => {
          counted.push(call[0]);
          return rateLimits.addToWindow(...call);
        },
      },
      clock: w.clock,
      log: { warn: () => undefined },
      monitor: { tick: () => w.next.report("a") },
    });
    expect(watch.name).toBe("experiments");
    await watch.run();
    await watch.settled();
    // the name is every build's of the cluster: a canary asks it of the primary workers
    expect(counted).toEqual(["@agboss/experiment-monitor-looks"]);
    w.next.report = () => Promise.reject(new Error("no store"));
    await w.clock.advance(seconds(30));
    await watch.run();
    await expect(watch.settled()).resolves.toBeUndefined();
  });
});
