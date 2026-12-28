/**
 * #1664: targeted unit tests for reflection-rollup shard survivors — anomaly samples, bucket keys,
 * feedback deltas, histograms, names, node metrics, preview sealing, record facts, recorder
 * lifecycle/warnings, repeat-ended, run deltas, workflow summaries, and metrics text errors.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { bareRecordOf, ComponentKind } from "../../src/flow/runtime/records.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { CostReport } from "../../src/finops/usage.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { reflectionMetricsOfText } from "../../src/infrastructure/reflection-metrics-text.js";
import { bucketOfDelta, NO_METRICS } from "../../src/infrastructure/reflection-rollup-merge.js";
import type { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import {
  anomalyOf,
  isPreviewWithinHistory,
  summaryOf,
} from "../../src/reflection/anomaly-sample.js";
import { bucketKeyOf } from "../../src/reflection/bucket-key.js";
import { feedbackRollupOf } from "../../src/reflection/feedback-delta.js";
import { durationOf, latencyIndexOf } from "../../src/reflection/histogram.js";
import { nameOf } from "../../src/reflection/names.js";
import {
  isCode,
  MAX_VISITS_CODE,
  nodesOf,
  TOOL_SPIN_CODE,
} from "../../src/reflection/node-metrics.js";
import {
  boundedPreviewJson,
  MAX_PREVIEW_CHARS,
  openedPreviewOf,
} from "../../src/reflection/preview-seal.js";
import { factsOfRecord } from "../../src/reflection/record-facts.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import { repeatEndedRuns, repeatLater } from "../../src/reflection/repeat-ended.js";
import { runRollupOf } from "../../src/reflection/run-delta.js";
import { workflowsOf } from "../../src/reflection/summary.js";
import { deltaOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { runOf, SETTINGS, visit } from "./run-facts.js";

describe("reflection-rollup pure modules (#1664)", () => {
  it("labels corrupt metrics text with reflection rollup bucket", () => {
    const err = (() => {
      try {
        reflectionMetricsOfText("not-json", { tenant: "acme" });
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((err as Error).message).toContain("reflection rollup bucket");
  });

  it("anomalyOf and summaryOf handle run-level errors, missing step errors, path limit 200/201, sorting, and missing preview TTL", () => {
    const okStep = visit("first", 5);
    const errStep = visit("second", 5, {
      error: { name: "Error", code: "b.err", message: "m", lineage: [] },
    });
    const runErr = { name: "Error", code: "a.err", message: "top", lineage: [] };
    const failed = runOf([okStep, errStep], {
      status: ExecutionHistoryStatus.Failed,
      error: runErr,
      path: Array.from({ length: 200 }, (_, i) => `n${String(i)}`),
    });

    const sample = anomalyOf(failed, SETTINGS, 10);
    expect(sample?.bucketKind).toBe("incident-or-abandoned-pause");
    expect(sample?.errorCode).toBe("a.err");
    expect(sample?.primaryNode).toBe("second");

    const parsed200 = JSON.parse(summaryOf(failed)) as {
      pathLength?: number;
      errorCodes: string[];
    };
    expect(Object.hasOwn(parsed200, "pathLength")).toBe(false);
    expect(parsed200.errorCodes).toEqual(["a.err", "b.err"]);

    const parsed201 = JSON.parse(summaryOf({ ...failed, path: [...failed.path, "extra"] })) as {
      pathLength?: number;
    };
    expect(parsed201.pathLength).toBe(201);

    // run-level tool-spin with no step errors
    const spinOnly = anomalyOf(
      runOf([], {
        status: ExecutionHistoryStatus.Failed,
        error: { name: "Error", code: TOOL_SPIN_CODE, message: "spin", lineage: [] },
      }),
      SETTINGS,
      0,
    );
    expect(spinOnly?.bucketKind).toBe("tool-spin");

    // failed with no errors at all yields undefined errorCode
    const silentFail = anomalyOf(
      runOf([okStep], { status: ExecutionHistoryStatus.Failed, error: undefined }),
      SETTINGS,
      0,
    );
    expect(silentFail?.errorCode).toBeUndefined();

    // step 0 without error followed by step 1 with error keeps real errorCode when facts.error is undefined
    const secondErr = anomalyOf(
      runOf([okStep, errStep], { status: ExecutionHistoryStatus.Failed, error: undefined }),
      SETTINGS,
      0,
    );
    expect(secondErr?.errorCode).toBe("b.err");

    // no preview TTL returns false
    expect(isPreviewWithinHistory("missing", new Date(0), new Date(0), SETTINGS)).toBe(false);
  });

  it("bucketKeyOf refuses invalid experimentId and variantId names", () => {
    const base = runOf([visit("a", 5)]);
    expect(bucketKeyOf({ ...base, experimentId: "__proto__" }, new Date(0), SETTINGS)).toEqual({
      refused: "the experiment or variant is a name no rollup may key by",
    });
    expect(bucketKeyOf({ ...base, variantId: "bad\nname" }, new Date(0), SETTINGS)).toEqual({
      refused: "the experiment or variant is a name no rollup may key by",
    });
  });

  it("feedbackRollupOf treats score 0 as no disagreement and converts USD to micros", () => {
    const run = runOf(
      [
        visit("a", 5, {
          judgeVerdicts: [
            {
              judge: bareRecordOf("j", ComponentKind.Judge),
              attempt: 0,
              passed: true,
            },
          ],
        }),
      ],
      {
        spend: CostReport.fromUsage([
          {
            caller: "a",
            model: "m",
            provider: "p",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: usd(0.5),
            costSource: CostSource.PriceTable,
          },
        ]),
      },
    );
    const neutral = feedbackRollupOf(run, { score: 0, recordedAt: new Date(1000) }, SETTINGS);
    expect("delta" in neutral && neutral.delta.judgeHumanDisagreements).toBe(0);

    const failedJudgedRun = runOf(
      [
        visit("a", 5, {
          judgeVerdicts: [
            {
              judge: bareRecordOf("j", ComponentKind.Judge),
              attempt: 0,
              passed: false,
            },
          ],
        }),
      ],
      { spend: CostReport.fromUsage([]) },
    );
    const neutralOnFail = feedbackRollupOf(
      failedJudgedRun,
      { score: 0, recordedAt: new Date(1000) },
      SETTINGS,
    );
    expect("delta" in neutralOnFail && neutralOnFail.delta.judgeHumanDisagreements).toBe(0);

    const neg = feedbackRollupOf(run, { score: -1, recordedAt: new Date(1000) }, SETTINGS);
    expect("delta" in neg && neg.delta.judgeHumanDisagreements).toBe(1);
    expect("anomaly" in neg && neg.anomaly?.spendMicros).toBe(500_000);
  });

  it("histogram, names, node-metrics, preview-seal, and record-facts boundaries", () => {
    expect(latencyIndexOf(0)).toBe(0);
    expect(latencyIndexOf(-5)).toBe(0);
    expect(Object.is(durationOf(-0), 0)).toBe(true);
    expect(nameOf("bad\x7fname")).toBeUndefined();
    expect(
      isCode({ name: "Error", code: MAX_VISITS_CODE, message: "m", lineage: [] }, MAX_VISITS_CODE),
    ).toBe(true);

    const okNodes = nodesOf([
      visit("a", 5, {
        judgeVerdicts: [{ judge: "j", attempt: 0, passed: false, reason: "no" } as never],
      }),
    ]);
    expect("nodes" in okNodes && okNodes.nodes.a?.judgeFailures).toBe(1);
    const passNodes = nodesOf([
      visit("a", 5, {
        judgeVerdicts: [{ judge: "j", attempt: 0, passed: true, reason: "ok" } as never],
      }),
    ]);
    expect("nodes" in passNodes && passNodes.nodes.a?.judgeFailures).toBe(0);

    const noOut = JSON.parse(boundedPreviewJson({ input: "hi", output: undefined })) as object;
    expect(Object.hasOwn(noOut, "output")).toBe(false);
    const exact = JSON.stringify({ input: "a".repeat(MAX_PREVIEW_CHARS - 12) });
    expect(exact.length).toBe(MAX_PREVIEW_CHARS);
    expect(boundedPreviewJson({ input: "a".repeat(MAX_PREVIEW_CHARS - 12) })).toBe(exact);
    expect(openedPreviewOf(undefined, { tenantId: "t", executionId: "e" }, "{bad")).toBeUndefined();

    const baseRec = asFixture<Parameters<typeof factsOfRecord>[0]>({
      tenantId: "acme",
      executionId: "e1",
      threadId: "t1",
      workflow: { name: "wf", version: "1", startedVersion: "1", configHash: "h" },
      status: ExecutionHistoryStatus.Failed,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(1000).toISOString(),
      steps: [visit("other", 5, { step: { nodeId: "other", visitNumber: 1 } as never })],
      pauses: [],
      children: [],
      path: ["other"],
      spend: CostReport.fromUsage([]),
      failedStep: { nodeId: "target", visitNumber: 1 },
      error: { code: "boom", message: "boom", lineage: [] },
    });
    expect(
      factsOfRecord({ ...baseRec, error: undefined }, { buildId: "b", profile: "p" }).steps,
    ).toHaveLength(1);
    expect(
      factsOfRecord({ ...baseRec, endedAt: undefined }, { buildId: "b", profile: "p" }).steps,
    ).toHaveLength(1);
    const withSynth = factsOfRecord(baseRec, { buildId: "b", profile: "p" }).steps[1];
    expect(withSynth?.judgeVerdicts).toEqual([]);
    expect(withSynth?.guardrailDecisions).toEqual([]);
  });

  it("runRollupOf counts guardrailBlockedRuns when only one step blocked, omits undefined counter, and skips paused anomaly", () => {
    const blocked = runOf([
      visit("a", 5),
      visit("b", 5, {
        guardrailDecisions: [{ guardrail: "g", isBlocked: true, reason: "no" } as never],
      }),
    ]);
    const made = runRollupOf(blocked, SETTINGS);
    expect("delta" in made && made.delta.metrics.guardrailBlockedRuns).toBe(1);

    const paused = runOf([visit("a", 5)], {
      status: ExecutionHistoryStatus.Paused,
      error: { name: "Error", code: TOOL_SPIN_CODE, message: "spin", lineage: [] },
    });
    const pausedMade = runRollupOf(paused, SETTINGS);
    expect("delta" in pausedMade && pausedMade.delta.runPhase).toBe("held");
    expect("anomaly" in pausedMade && pausedMade.anomaly).toBeUndefined();

    // status not in ENDED_COUNTER omits any undefined counter key
    const unmapped = runOf([visit("a", 5)], {
      status: ExecutionHistoryStatus.Running,
      error: undefined,
    });
    const unmappedMade = runRollupOf(unmapped, SETTINGS);
    expect("delta" in unmappedMade && Object.hasOwn(unmappedMade.delta.metrics, "undefined")).toBe(
      false,
    );
  });

  it("workflowsOf merges duplicate workflows and sorts alphabetically", () => {
    const make = (workflow: string) =>
      bucketOfDelta(deltaOf({ workflow, metrics: { ...NO_METRICS, totalRuns: 1 } }));
    const sorted = workflowsOf([make("zeta"), make("alpha"), make("mid"), make("alpha")]);
    expect(sorted.map((w) => w.workflow)).toEqual(["alpha", "mid", "zeta"]);
    expect(sorted[0]?.totals.totalRuns).toBe(2);
  });
});

describe("ReflectionRecorder and repeat-ended (#1664)", () => {
  it("logs refused, failed, erased-feedback retry, and dropped rollups with exact fields", async () => {
    const warnings: { code: string; text: string; fields: Readonly<Record<string, unknown>> }[] =
      [];
    const log = {
      warn: (code: string, text: string, fields: Readonly<Record<string, unknown>>) => {
        warnings.push({ code, text, fields });
      },
    };
    let feedbackCalls = 0;
    const store = asFixture<ReflectionRollupRepository>({
      recordRunDelta: vi.fn(() => Promise.reject(new Error("db down"))),
      recordFeedbackDelta: vi.fn(() => {
        feedbackCalls += 1;
        return Promise.reject(new ExecutionError.Erased({ rootExecutionId: "r-fb" }));
      }),
    });
    const variantOf = vi.fn(() => Promise.reject(new Error("variant gone")));
    const recorder = new ReflectionRecorder(store, SETTINGS, log, 1, variantOf);

    // written() and flush() when idle return immediately without subscribing to the signal or scheduling #writeAll()
    const idle = new AbortController();
    const listen = vi.spyOn(idle.signal, "addEventListener");
    await recorder.written(idle.signal);
    await recorder.flush(idle.signal);
    expect(listen).not.toHaveBeenCalled();

    // flush() with a non-aborted deadline keeps rollups queued right as #writeAll finishes (#sayDropped)
    const writtenIds: string[] = [];
    const gatedStore = asFixture<ReflectionRollupRepository>({
      recordRunDelta: vi.fn((delta) => {
        writtenIds.push(delta.rootExecutionId);
        return Promise.resolve();
      }),
    });
    let reentered = false;
    const gated: ReflectionRecorder = new ReflectionRecorder(
      gatedStore,
      SETTINGS,
      {
        warn: () => {
          if (reentered) return;
          reentered = true;
          gated.recordEnded(
            runOf([visit("a", 5)], { executionId: "r-flush-3", experimentId: "e" }),
          );
        },
      },
      1,
    );
    gated.recordEnded(runOf([visit("a", 5)], { executionId: "r-flush-1", experimentId: "e" }));
    gated.recordEnded(runOf([visit("a", 5)], { executionId: "r-flush-2", experimentId: "e" }));
    await gated.flush(new AbortController().signal);
    await gated.written();
    expect(gated.droppedRollups).toBe(1);
    expect(writtenIds).toEqual(["r-flush-2", "r-flush-3"]);

    // run with explicit experimentId skips variantOf
    recorder.recordEnded(runOf([visit("a", 5)], { executionId: "r-exp", experimentId: "exp-1" }));
    expect(variantOf).not.toHaveBeenCalled();
    await recorder.written();
    expect(
      warnings.some(
        (w) =>
          w.code === "reflection.failed" &&
          w.text.includes("could not be written") &&
          w.fields.executionId === "r-exp",
      ),
    ).toBe(true);

    // refused run, pause, and feedback names
    const badRun = runOf([visit("a", 5)], {
      executionId: "r-bad",
      workflow: "__proto__",
      experimentId: "e",
    });
    recorder.recordEnded(badRun);
    await recorder.written();
    expect(
      warnings.some((w) => w.code === "reflection.refused" && w.text.includes("was refused:")),
    ).toBe(true);

    const plainRecorder = new ReflectionRecorder(store, SETTINGS, log, 1);
    plainRecorder.recordPause(
      { tenantId: "acme", rootExecutionId: "r-p", pauseId: "p-1", askedAt: new Date(0) },
      new Date(0),
      () =>
        Promise.resolve({
          tenantId: "acme",
          workflow: "__proto__",
          buildId: "b",
          profile: "p",
          isShadowDryRun: false,
        }),
    );
    await plainRecorder.written();
    expect(
      warnings.some(
        (w) =>
          w.code === "reflection.refused" &&
          w.text.includes(
            "was refused: the workflow, build or profile is a name no rollup may key by",
          ),
      ),
    ).toBe(true);

    recorder.recordFeedback(badRun, { score: 1, recordedAt: new Date(0) });
    await recorder.written();
    expect(
      warnings.filter(
        (w) =>
          w.code === "reflection.refused" &&
          w.text.includes(
            "was refused: the workflow, build or profile is a name no rollup may key by",
          ),
      ).length,
    ).toBeGreaterThanOrEqual(3);

    // feedback refused for ErasureInProgressError (not Erased) and run refused for Erased return silently
    let inProgressCalls = 0;
    const { ErasureInProgressError } = await import("../../src/core/erasure-errors.js");
    const erasingStore = asFixture<ReflectionRollupRepository>({
      recordRunDelta: () => Promise.reject(new ExecutionError.Erased({ rootExecutionId: "r-e" })),
      recordFeedbackDelta: () => {
        inProgressCalls += 1;
        return Promise.reject(new ErasureInProgressError());
      },
    });
    const erasingRec = new ReflectionRecorder(erasingStore, SETTINGS, log, 1);
    erasingRec.recordEnded(runOf([visit("a", 5)], { executionId: "r-e" }));
    erasingRec.recordFeedback(runOf([visit("a", 5)], { executionId: "r-eip" }), {
      score: 1,
      recordedAt: new Date(0),
    });
    await erasingRec.written();
    await erasingRec.flush();
    expect(inProgressCalls).toBe(1);

    // written(signal) cleans up its abort listener once done
    const waitStore = asFixture<ReflectionRollupRepository>({
      recordRunDelta: () => Promise.resolve(),
    });
    const waitRec = new ReflectionRecorder(waitStore, SETTINGS, log, 1);
    const waitSignal = new AbortController();
    const addSpy = vi.spyOn(waitSignal.signal, "addEventListener");
    let removeCalls = 0;
    const passedOpts: unknown[] = [];
    addSpy.mockImplementation((_type, _listener, options) => {
      passedOpts.push(options);
      if (
        typeof options === "object" &&
        "signal" in options &&
        options.signal instanceof AbortSignal
      ) {
        options.signal.addEventListener("abort", () => {
          removeCalls += 1;
        });
      }
    });
    waitRec.recordEnded(runOf([visit("a", 5)], { executionId: "r-wait" }));
    await waitRec.written(waitSignal.signal);
    expect(passedOpts.length).toBe(1);
    expect(removeCalls).toBe(1);
    addSpy.mockRestore();

    // dropped pending item whose variantOf rejected does not cause an unhandled rejection
    const droppingStore = asFixture<ReflectionRollupRepository>({
      recordRunDelta: () => Promise.resolve(),
    });
    const droppingRec = new ReflectionRecorder(droppingStore, SETTINGS, log, 1, () =>
      Promise.reject(new Error("variant boom")),
    );
    droppingRec.recordEnded(runOf([visit("a", 5)], { executionId: "r-drop-1" }));
    droppingRec.recordEnded(runOf([visit("a", 5)], { executionId: "r-drop-2" }));
    await droppingRec.written();
    expect(droppingRec.droppedRollups).toBe(1);

    // feedback erased twice: queued as wait -> retried on flush -> warned as gone
    const fbRun = runOf([visit("a", 5)], { executionId: "r-fb", experimentId: "e" });
    recorder.recordFeedback(fbRun, { score: 1, recordedAt: new Date(0) });
    await recorder.written();
    await recorder.flush();
    expect(feedbackCalls).toBe(2);
    expect(
      warnings.some(
        (w) =>
          w.code === "reflection.failed" && w.text.includes("was dropped: its run's data is gone"),
      ),
    ).toBe(true);

    // queue overflow + aborted flush counts dropped and logs { dropped }
    const slowStore = asFixture<ReflectionRollupRepository>({
      recordRunDelta: () => new Promise<void>(() => undefined),
    });
    const slow = new ReflectionRecorder(slowStore, SETTINGS, log, 1);
    const ac = new AbortController();
    slow.recordEnded(runOf([visit("a", 5)], { executionId: "d1" }));
    slow.recordEnded(runOf([visit("a", 5)], { executionId: "d2" }));
    slow.recordEnded(runOf([visit("a", 5)], { executionId: "d3" }));
    ac.abort();
    await slow.flush(ac.signal);
    expect(slow.droppedRollups).toBe(2);
    expect(warnings.some((w) => w.code === "reflection.dropped" && w.fields.dropped === 2)).toBe(
      true,
    );
  });

  it("repeatEndedRuns omits cursor on page 1, handles missing endedAt, and repeatLater honours empty list and abort", async () => {
    const queryCalls: Record<string, unknown>[] = [];
    const find = vi.fn(() => Promise.resolve(undefined));
    const recorder = { recordEnded: vi.fn(), written: () => Promise.resolve() };
    const ac = new AbortController();
    const parts = {
      history: {
        query: (q: Record<string, unknown>) => {
          queryCalls.push(q);
          return Promise.resolve({
            items: [
              asFixture({
                tenantId: "acme",
                executionId: "no-end",
                threadId: "t",
                application: { name: "app", version: "1", instanceId: "i" },
                workflow: { name: "wf", version: "1", startedVersion: "1", configHash: "h" },
                status: ExecutionHistoryStatus.Finished,
                startedAt: new Date(0).toISOString(),
                steps: [],
                pauses: [],
                children: [],
                path: [],
                spend: CostReport.fromUsage([]),
              }),
            ],
            nextCursor: undefined,
          });
        },
        findByTenantIdAndExecutionId: find,
      },
      recorder,
      application: "app",
      now: new Date(10_000),
      repeatAfterMs: 5_000,
      lateOf: () => () => Promise.resolve({}),
      signal: ac.signal,
    };

    const res = await repeatEndedRuns(parts as never);
    expect(res).toEqual({ repeated: 1, tooRecent: [] });
    expect(recorder.recordEnded).toHaveBeenCalledWith(
      expect.objectContaining({ buildId: "unknown", profile: "base" }),
      expect.any(Function),
    );
    expect(Object.hasOwn(queryCalls[0] ?? {}, "cursor")).toBe(false);

    const sleep = vi.fn(() => Promise.resolve());
    const clock = asFixture<{ sleep: typeof sleep }>({ sleep });
    await repeatLater(parts as never, [], clock as never);
    expect(sleep).not.toHaveBeenCalled();

    const aborted = new AbortController();
    aborted.abort();
    await repeatLater(
      { ...parts, signal: aborted.signal } as never,
      [{ tenantId: "acme", executionId: "e1" }],
      clock as never,
    );
    expect(find).not.toHaveBeenCalled();

    sleep.mockClear();
    await repeatLater(parts as never, [{ tenantId: "acme", executionId: "e1" }], clock as never);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledWith("acme", "e1");
  });
});
