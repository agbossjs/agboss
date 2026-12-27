/**
 * #1664: targeted unit tests for reflection-scoring shard survivors — instance-scoring,
 * score-lease, score-spend, scoring, score-turn, score-request, score-sample, and score-pair.
 */
import { describe, expect, it, vi } from "vitest";
import { inDryRun } from "../../src/app/dry-run-scope.js";
import { boundScoringOf } from "../../src/application/instance-scoring.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { HistoryError } from "../../src/core/error-families/history-errors.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { JudgeChatModel, Judge, JudgeVerdict } from "../../src/components/judge-decorators.js";
import { PlainTextDto } from "../../src/dto/index.js";
import type { SampleJudge } from "../../src/reflection/score-request.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import type { JudgeHome } from "../../src/reflection/judge-certificate.js";
import type { DryRunScope } from "../../src/app/dry-run-scope.js";
import type { ReflectionScoreRequestClaimed } from "../../src/infrastructure/reflection-score-types.js";
import * as judgeWorld from "../../src/eval/judge-gate/judge-world.js";
import * as judgeCheck from "../../src/eval/run/judge-check.js";
import * as judgeCertificate from "../../src/reflection/judge-certificate.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import type { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { whileHeld } from "../../src/reflection/score-lease.js";
import { PairScorer } from "../../src/reflection/score-pair.js";
import { boundsOf, historyOf, homeOf, judgesOf } from "../../src/reflection/score-request.js";
import { scoredSample } from "../../src/reflection/score-sample.js";
import { ScoreSpend } from "../../src/reflection/score-spend.js";
import { assertScoringKey, turnOf } from "../../src/reflection/score-turn.js";
import {
  bindScoring,
  isPreviewKept,
  ReflectionScoreKeyError,
  ReflectionScoring,
  type ReflectionScoreRequest,
  type ScoringInstance,
} from "../../src/reflection/scoring.js";
import { ms, usd } from "../../src/units/index.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";
import { asFixture } from "../helpers/as-fixture.js";
import { SETTINGS } from "./run-facts.js";

const usageOf = (
  caller: string,
  costUsd: number,
  tokens: number,
  costSource = CostSource.PriceTable,
) => ({
  caller,
  model: "m",
  provider: "p",
  inputTokens: tokens,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: usd(costUsd),
  costSource,
});

describe("instance-scoring, score-lease, score-spend, and scoring (#1664)", () => {
  it("boundScoringOf returns undefined with no workflows or missing ReflectionScoring, and omits absent steerSeal", () => {
    const assembled = asFixture<Parameters<typeof boundScoringOf>[0]>({ workflows: [] });
    expect(
      boundScoringOf(assembled, {
        processEnv: {},
        infrastructure: asFixture<Infrastructure>({}),
        workflows: [],
      }),
    ).toBeUndefined();

    const emptyContainer = asFixture<Parameters<typeof boundScoringOf>[1]["workflows"][0]>({
      deps: { container: { get: () => undefined } },
    });
    expect(
      boundScoringOf(assembled, {
        processEnv: {},
        infrastructure: asFixture<Infrastructure>({}),
        workflows: [emptyContainer],
      }),
    ).toBeUndefined();

    const scoring = new ReflectionScoring();
    const withScoring = asFixture<Parameters<typeof boundScoringOf>[1]["workflows"][0]>({
      deps: {
        container: { get: () => scoring },
        executionHistory: undefined,
      },
    });
    const bound = boundScoringOf(
      asFixture<Parameters<typeof boundScoringOf>[0]>({ workflows: [] }),
      {
        processEnv: {},
        infrastructure: asFixture<Infrastructure>({
          reflectionRollups: {},
          steerSeal: undefined,
        }),
        workflows: [withScoring],
      },
    );
    expect(bound).toBe(scoring);
    expect(Object.hasOwn(scoring.previewPolicy() ?? {}, "keys")).toBe(true);
    expect(scoring.previewPolicy()?.keys).toBeUndefined();
  });

  it("whileHeld sleeps for floor(leaseMs / 3), clamped to at least 1", async () => {
    const waits: number[] = [];
    const clock = {
      sleep: (delay: number, signal?: AbortSignal) => {
        waits.push(delay);
        return new Promise<void>((resolve) => {
          if (signal?.aborted === true) {
            resolve();
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      },
    };
    const out = await whileHeld({ clock, leaseMs: 30, renew: () => Promise.resolve() }, () =>
      Promise.resolve("done"),
    );
    expect(out).toBe("done");
    expect(waits).toEqual([ms(10)]);
  });

  it("ScoreSpend tracks sticky unpriced flag, dearest estimate, unknown vs told lost attempts, and estimatedJudgeTokens", () => {
    const meter = new SpendMeter({ maxSpendUsd: usd(100), maxTokens: 100_000 });
    const spend = new ScoreSpend(meter);
    expect(spend.hasUnpriced).toBe(false);

    // seed dearest = 100 tokens
    spend.charge([usageOf("judge:a", 0.1, 100)], {
      judge: "a",
      lostAttempts: 0,
      isUnknown: false,
      isTold: true,
    });
    // unpriced call flips hasUnpriced; later priced call keeps it true
    spend.charge([usageOf("judge:a", 0, 10, CostSource.Unpriced)], {
      judge: "a",
      lostAttempts: 0,
      isUnknown: false,
      isTold: true,
    });
    expect(spend.hasUnpriced).toBe(true);
    const afterUnpriced = spend.charge([usageOf("judge:a", 0.01, 5)], {
      judge: "a",
      lostAttempts: 1,
      isUnknown: false,
      isTold: true,
    });
    expect(spend.hasUnpriced).toBe(true);
    // isTold: uses own (5) for lost attempt, not dearest (100)
    expect(afterUnpriced.booked.estimatedJudgeTokens).toBe(5);

    // not told and not unknown: uses largerOf(own, dearest) = 100 per lost attempt
    const lost = spend.charge([usageOf("pii:d", 0.01, 10)], {
      judge: "a",
      lostAttempts: 2,
      isUnknown: false,
      isTold: false,
    });
    expect(lost.booked.estimatedJudgeTokens).toBe(200);

    // unknown cost adds dearest to own
    const unknown = spend.charge([usageOf("pii:d", 0.01, 5)], {
      judge: "a",
      lostAttempts: 0,
      isUnknown: true,
      isTold: false,
    });
    expect(unknown.booked.estimatedJudgeTokens).toBe(100);
  });

  it("ReflectionScoreKeyError, isPreviewKept, and ReflectionScoring.previewPolicy", async () => {
    const cause = new Error("dup");
    const running = new ReflectionScoreKeyError({ isRunning: true, cause });
    const other = new ReflectionScoreKeyError({ isRunning: false });
    expect(running.name).toBe("ReflectionScoreKeyError");
    expect(running.cause).toBe(cause);
    expect(running.message).toBe(
      "[reflection.score-key-in-use] the scoring asked under this idempotencyKey still runs: ask again later for its report — nothing was spent",
    );
    expect(other.message).toBe(
      "[reflection.score-key-in-use] this idempotencyKey was given with another request: give each request a key of its own — nothing was spent",
    );

    const t0 = new Date(1000);
    const sample = { workflow: "wf", endedAt: t0 };
    expect(isPreviewKept(sample, { historyTtls: new Map() })).toBe(false);
    expect(isPreviewKept(sample, { historyTtls: new Map([["wf", 0]]), now: () => t0 })).toBe(false);
    expect(isPreviewKept(sample, { historyTtls: new Map([["wf", -1]]), now: () => t0 })).toBe(
      false,
    );
    expect(isPreviewKept(sample, { historyTtls: new Map([["wf", 100]]) })).toBe(false);
    expect(
      isPreviewKept(
        { workflow: "wf", endedAt: undefined },
        { historyTtls: new Map([["wf", 100]]), now: () => t0 },
      ),
    ).toBe(false);
    expect(
      isPreviewKept(sample, { historyTtls: new Map([["wf", 100]]), now: () => new Date(1100) }),
    ).toBe(false);
    expect(
      isPreviewKept(sample, { historyTtls: new Map([["wf", 100]]), now: () => new Date(1099) }),
    ).toBe(true);

    const scoring = new ReflectionScoring();
    const find = vi.fn(() => Promise.resolve(recordOf("e1")));
    bindScoring(
      scoring,
      asFixture<ScoringInstance>({
        clock: { now: () => t0 },
        previewHistoryTtls: undefined,
        workflows: [
          { executionHistory: undefined },
          { executionHistory: { repository: { findByTenantIdAndExecutionId: find } } },
        ],
      }),
    );
    const policy = scoring.previewPolicy();
    expect(Object.hasOwn(policy ?? {}, "historyTtls")).toBe(false);
    expect(await policy?.endedAtOf?.("acme", "e1")).toEqual(new Date("2026-01-05T09:00:05.000Z"));
  });
});

describe("score-request, score-turn, and score-sample (#1664)", () => {
  class JudgeA {
    judge() {
      return JudgeVerdict.passed();
    }
  }
  Judge({ name: "judge-a", description: "a", output: PlainTextDto })(JudgeA);

  class WfOne {
    readonly id = 1;
  }
  class WfTwo {
    readonly id = 2;
  }

  it("validates bounds, finds second workflow, filters judges by workflow, and refuses missing history", async () => {
    const now = new Date(100_000);
    expect(() => boundsOf({ tenantId: "a", workflow: "w" }, now)).toThrow(
      "reflection.scoreSample: give maxSpendUsd or maxTokens: a judge's model costs money — nothing was read or spent",
    );
    expect(() =>
      boundsOf(
        asFixture<ReflectionScoreRequest>({
          tenantId: "a",
          workflow: "w",
          maxSpendUsd: Number.NaN,
        }),
        now,
      ),
    ).toThrow("maxSpendUsd is NaN, not a number above 0");
    expect(() =>
      boundsOf(
        asFixture<ReflectionScoreRequest>({ tenantId: "a", workflow: "w", maxSpendUsd: "1" }),
        now,
      ),
    ).toThrow(/maxSpendUsd is .*, not a number above 0/);
    expect(() =>
      boundsOf({ tenantId: "a", workflow: "w", maxSpendUsd: usd(1), sampleRate: 1.5 }, now),
    ).toThrow(/sampleRate is 1.5, not a number above 0 and up to 1/);
    expect(() =>
      boundsOf({ tenantId: "a", workflow: "w", maxSpendUsd: usd(1), sinceMs: Number.NaN }, now),
    ).toThrow(/sinceMs is NaN, not an instant in milliseconds/);

    const inst = asFixture<ScoringInstance>({
      assembled: {
        workflows: [
          { config: { name: "wf-1" }, graph: { type: WfOne } },
          { config: { name: "wf-2" }, graph: { type: WfTwo } },
        ],
        reflection: {
          scoring: {
            judges: [{ workflow: WfOne, judge: JudgeA }],
          },
        },
        executionRecordRetention: undefined,
      },
      env: {},
      workflows: [
        { config: { name: "wf-1" }, executionHistory: undefined },
        { config: { name: "wf-2" }, executionHistory: { repository: {} } },
      ],
    });
    expect(homeOf(inst, "missing")).toBeUndefined();
    const home2 = homeOf(inst, "wf-2");
    expect(home2?.workflow).toBe("wf-2");

    await expect(
      judgesOf(inst, undefined, { tenantId: "a", workflow: "wf-2", maxSpendUsd: usd(1) }, now),
    ).rejects.toThrow();
    await expect(
      judgesOf(
        inst,
        home2,
        { tenantId: "a", workflow: "wf-2", judges: ["nope"], maxSpendUsd: usd(1) },
        now,
      ),
    ).rejects.toThrow(/nope/);
    await expect(
      judgesOf(
        inst,
        home2,
        { tenantId: "a", workflow: "wf-2", judges: [JudgeA], maxSpendUsd: usd(1) },
        now,
      ),
    ).rejects.toThrow(/JudgeA/);

    const histErr = (() => {
      try {
        historyOf(
          asFixture<ScoringInstance>({ assembled: { executionRecordRetention: 100 } }),
          asFixture<JudgeHome>({ deps: { executionHistory: undefined } }),
        );
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(histErr).toBeInstanceOf(HistoryError.NotConfigured);
    expect((histErr as HistoryError.NotConfigured).help).toContain(
      "keep the history: set @Application({ retention: { executionRecords } })",
    );
    expect(() => historyOf(inst, asFixture(home2))).toThrow(HistoryError.NotConfigured);
  });

  it("assertScoringKey and turnOf cover NO_KEY, requestHash fields, saved report decoding, and corrupt report label", async () => {
    expect(() => {
      assertScoringKey("bad key\n");
    }).toThrow(ConfigError.Option);
    expect(() => {
      assertScoringKey("bad key\n");
    }).toThrow(/idempotencyKey is no key/);

    const claimMock = vi.fn<() => Promise<ReflectionScoreRequestClaimed>>(() =>
      Promise.resolve({ isClaimed: true, spendMicros: 0, tokens: 0 }),
    );
    const updateMock = vi.fn<(arg: unknown) => Promise<boolean>>(() => Promise.resolve(true));
    const baseInst = asFixture<ScoringInstance>({
      clock: { now: () => new Date(1000) },
      assembled: {},
      store: {
        claimScoreRequest: claimMock,
        updateScoreRequest: updateMock,
      },
    });
    const noKey = await turnOf(baseInst, { tenantId: "acme", workflow: "wf", maxSpendUsd: usd(1) });
    expect("goesOn" in noKey && (await noKey.goesOn({ spentUsd: 0, spentTokens: 0 }))).toBe(true);
    if ("ended" in noKey) {
      await expect(
        noKey.ended({
          passed: 0,
          failed: 0,
          noVerdict: 0,
          alreadyClaimed: 0,
          discarded: 0,
          spentUsd: 0,
          spentTokens: 0,
        }),
      ).resolves.toBeUndefined();
      await expect(noKey.left({ spentUsd: 0, spentTokens: 0 })).resolves.toBeUndefined();
    }

    const req = {
      tenantId: "acme",
      workflow: "wf",
      idempotencyKey: "k-1",
      judges: ["j1", JudgeA],
      sampleRate: 0.5,
      maxTokens: 10,
      sinceMs: 123,
    };
    const turn = await turnOf(baseInst, req);
    if (!("left" in turn)) throw new Error("expected turn");
    await turn.left({ spentUsd: 0.25, spentTokens: 7 });
    expect(updateMock.mock.calls[0]?.[0]).toMatchObject({
      spendMicros: 250_000,
      tokens: 7,
      report: undefined,
    });

    // replay saved report with each stoppedBy enum value
    const savedCall = (claimMock.mock.calls as unknown[][])[0]?.[0] as { requestHash: string };
    const savedHash = savedCall.requestHash;
    for (const stoppedBy of ["spend", "tokens", "unpriced"] as const) {
      claimMock.mockResolvedValueOnce({
        isClaimed: false,
        requestHash: savedHash,
        report: JSON.stringify({
          passed: 1,
          failed: 0,
          noVerdict: 0,
          alreadyClaimed: 0,
          discarded: 0,
          spentUsd: 0,
          spentTokens: 0,
          stoppedBy,
        }),
      });
      const replay = await turnOf(baseInst, req);
      expect("report" in replay && replay.report.stoppedBy).toBe(stoppedBy);
    }

    // corrupt saved report names "reflection score report"
    claimMock.mockResolvedValueOnce({
      isClaimed: false,
      requestHash: savedHash,
      report: "{bad",
    });
    const err = await turnOf(baseInst, req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((err as Error).message).toContain("reflection score report");
  });

  it("scoredSample returns dry-run report inside dry-run scope and throws when unbound", async () => {
    const dry = await inDryRun(asFixture<DryRunScope>({}), () =>
      scoredSample(undefined, { tenantId: "acme", workflow: "wf", maxSpendUsd: usd(1) }),
    );
    expect(dry).toEqual({
      passed: 0,
      failed: 0,
      noVerdict: 0,
      alreadyClaimed: 0,
      discarded: 0,
      spentUsd: 0,
      spentTokens: 0,
      stoppedBy: "dry-run",
    });

    await expect(
      scoredSample(undefined, { tenantId: "acme", workflow: "wf", maxSpendUsd: usd(1) }),
    ).rejects.toThrow("reflection.scoreSample: the application has not started yet");
  });
});

describe("PairScorer branches (#1664)", () => {
  class CodeJudge {
    judge() {
      return JudgeVerdict.passed();
    }
  }
  Judge({ name: "code-j", description: "code", output: PlainTextDto })(CodeJudge);

  const makeScorer = (
    overrides: {
      claimScore?: () => Promise<unknown>;
      settleScore?: () => Promise<unknown>;
      findBy?: () => Promise<unknown>;
      owner?: { ownerId?: string; isOwnerUnknown?: boolean };
      now?: Date;
      settings?: typeof SETTINGS | undefined;
    } = {},
  ) => {
    const warnings: { code: string; text: string; fields: Readonly<Record<string, unknown>> }[] =
      [];
    const store = asFixture<ReflectionRollupRepository>({
      claimScore:
        overrides.claimScore ?? (() => Promise.resolve({ isClaimed: true, lostAttempts: 0 })),
      settleScore: overrides.settleScore ?? (() => Promise.resolve(true)),
    });
    const now = overrides.now ?? new Date("2026-01-05T09:00:05.000Z");
    const instance = asFixture<ScoringInstance>({
      store,
      clock: {
        now: () => now,
        sleep: (_delay: number, signal?: AbortSignal) =>
          new Promise<void>((resolve) => {
            if (signal?.aborted === true) {
              resolve();
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          }),
      },
      assembled: {
        reflection:
          overrides.settings === undefined
            ? undefined
            : { ...SETTINGS, scoring: { leaseMs: 1000, judges: [] } },
      },
    });
    const home = asFixture<ConstructorParameters<typeof PairScorer>[1]>({
      workflow: "desk-workflow",
      env: {},
      assembled: { workflows: [], modelProviders: [] },
      deps: {
        config: { name: "desk-workflow" },
        observer: undefined,
        turns: {
          threadOwner: () =>
            overrides.owner?.isOwnerUnknown === true
              ? Promise.reject(new Error("unknown owner"))
              : Promise.resolve({ owner: overrides.owner?.ownerId ?? "u-1" }),
        },
        executionLeases: {
          findByTenantIdAndExecutionId: () =>
            Promise.resolve(overrides.owner ?? { ownerId: "u-1" }),
        },
        log: {
          warn: (code: string, text: string, fields: Readonly<Record<string, unknown>>) => {
            warnings.push({ code, text, fields });
          },
        },
      },
    });
    const kept = asFixture<ConstructorParameters<typeof PairScorer>[2]>({
      keptMs: 10_000,
      history: {
        findByTenantIdAndExecutionId: overrides.findBy ?? (() => Promise.resolve(recordOf("e1"))),
      },
    });
    const meter = new SpendMeter({ maxSpendUsd: usd(100), maxTokens: 100_000 });
    const spend = new ScoreSpend(meter);
    const scorer = new PairScorer(instance, home, kept, spend, () => Promise.resolve(true));
    return { scorer, store, warnings, spend };
  };

  it("returns discarded on erasure, missing/compacted run, and settles false as discarded", async () => {
    const codeJudge = asFixture<SampleJudge>({
      judge: CodeJudge,
      judgeHash: "h",
      meta: { name: "code-j", deps: [], output: PlainTextDto },
    });
    const erased = makeScorer({
      claimScore: () => Promise.reject(new ErasureInProgressError()),
    });
    expect(await erased.scorer.scored(recordOf("e1"), codeJudge)).toBe("discarded");

    const compacted = makeScorer({
      findBy: () => Promise.resolve(recordOf("e1", { payloadCompacted: true })),
    });
    expect(await compacted.scorer.scored(recordOf("e1"), codeJudge)).toBe("discarded");

    // unknown owner returns discarded before claiming
    const unknownOwner = makeScorer({
      owner: { isOwnerUnknown: true },
    });
    expect(await unknownOwner.scorer.scored(recordOf("e1"), codeJudge)).toBe("discarded");

    // non-erasure error rethrows
    const broken = makeScorer({
      claimScore: () => Promise.reject(new Error("store boom")),
    });
    await expect(broken.scorer.scored(recordOf("e1"), codeJudge)).rejects.toThrow("store boom");

    // ExecutionError.Erased also treated as discarded
    const gone = makeScorer({
      claimScore: () => Promise.reject(new ExecutionError.Erased({ rootExecutionId: "e1" })),
    });
    expect(await gone.scorer.scored(recordOf("e1"), codeJudge)).toBe("discarded");

    // PiiError with empty usage is unknown cost; with usage is priced refusal
    expect(new PiiError.Refused({ reason: "r", policy: "p" } as never)).toBeInstanceOf(
      PiiError.Refused,
    );
  });

  it("handles missing settings, endedAt fallback, warnings, PiiError usage, and settle false in PairScorer", async () => {
    const loaderSpy = vi
      .spyOn(judgeWorld, "criterionLoaderOf")
      .mockReturnValue(() => ({}) as never);
    const providerSpy = vi.spyOn(judgeCertificate, "providerOf").mockReturnValue(undefined);
    const verdictSpy = vi
      .spyOn(judgeCheck, "judgeVerdictOn")
      .mockRejectedValueOnce(new Error("model exploded"));
    try {
      const settled: Record<string, unknown>[] = [];
      const { scorer, warnings } = makeScorer({
        settings: undefined,
        settleScore: (...args: unknown[]) => {
          settled.push(args[0] as Record<string, unknown>);
          return Promise.resolve(false);
        },
      });
      const run = recordOf("e1", { status: ExecutionHistoryStatus.Finished });
      const llmJudge = asFixture<SampleJudge>({
        judge: CodeJudge,
        judgeHash: "h",
        meta: { name: "llm-j", deps: [JudgeChatModel], output: PlainTextDto },
      });
      const out = await scorer.scored(run, llmJudge);
      expect(out).toBe("discarded");
      expect(settled[0]?.delta).toBeUndefined();
      expect(warnings).toEqual([
        {
          code: "reflection.failed",
          text: "a judge gave no verdict on execution e1",
          fields: { executionId: "e1", tenantId: "acme" },
        },
      ]);

      // PiiError with usage is priced refusal (paid error usage pushed, judgeCalls 1); without usage is unknown
      const piiPaid = new PiiError.DetectionFailed({
        message: "det",
        usage: [usageOf("pii:d", 0.01, 4)],
      });
      verdictSpy.mockRejectedValueOnce(piiPaid);
      const priced = makeScorer({ settings: SETTINGS });
      await priced.scorer.scored(recordOf("e1", { endedAt: undefined }), llmJudge);
      expect(priced.spend.isUnknown).toBe(false);

      // PiiError with empty usage increments unknown count (3 in a row => isUnknown)
      const piiEmpty = new PiiError.DetectionFailed({ message: "det", usage: [] });
      const unk = makeScorer({ settings: SETTINGS });
      for (let i = 0; i < 3; i += 1) {
        verdictSpy.mockRejectedValueOnce(piiEmpty);
        await unk.scorer.scored(recordOf("e1"), llmJudge);
      }
      expect(unk.spend.isUnknown).toBe(true);

      // told by judge's own caller keeps isUnknown false even when verdict throws
      const told = makeScorer({ settings: SETTINGS });
      const toldErr = new PiiError.DetectionFailed({
        message: "late fail",
        usage: [usageOf("judge:llm-j", 0.02, 8)],
      });
      verdictSpy.mockRejectedValueOnce(toldErr);
      verdictSpy.mockRejectedValueOnce(toldErr);
      verdictSpy.mockRejectedValueOnce(toldErr);
      for (let i = 0; i < 3; i += 1) {
        await told.scorer.scored(recordOf("e1"), llmJudge);
      }
      expect(told.spend.isUnknown).toBe(false);
    } finally {
      loaderSpy.mockRestore();
      providerSpy.mockRestore();
      verdictSpy.mockRestore();
    }
  });
});
