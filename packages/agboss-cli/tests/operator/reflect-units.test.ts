/**
 * Unit tests for surviving mutants in `src/reflect.ts` and `src/threads.ts`: error codes, messages,
 * hints, `--sample 1`, `--max-tokens 0`, judge spend equality (`judgeCalls === estimatedJudgeCalls`),
 * `stoppedBy`, and thread cancel vs other verbs error mapping.
 */
import { ExecutionError } from "@agboss/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";

const { mockSurface, openOperatorSurface } = vi.hoisted(() => {
  const surface = {
    close: vi.fn(() => Promise.resolve()),
    reflection: {
      summarize: vi.fn(),
      detectHotspots: vi.fn(),
      listAnomalies: vi.fn(),
      getSample: vi.fn(),
      scoreSample: vi.fn(),
    },
    cancelThread: vi.fn(),
    stopThread: vi.fn(),
    pauseThread: vi.fn(),
    unpauseThread: vi.fn(),
    getThreadHistory: vi.fn(),
  };
  return { mockSurface: surface, openOperatorSurface: vi.fn(() => Promise.resolve(surface)) };
});

vi.mock("../../src/operator/open-surface.js", () => ({ openOperatorSurface }));

import { handle as handleReflect } from "../../src/reflect.js";
import { handle as handleThreads } from "../../src/threads.js";

const ctxOf = (
  positionals: readonly string[],
  values: CommandContext["values"] = {},
): { readonly context: CommandContext; readonly said: string[] } => {
  const said: string[] = [];
  const context = asFixture<CommandContext>({
    command: "reflect",
    positionals,
    values,
    json: false,
    io: {
      env: {},
      cwd: "/tmp",
      stdinIsTTY: false,
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
    },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });
  return { context, said };
};

const cliErrorOf = async (fn: () => Promise<unknown>): Promise<CliError> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("expected CliError");
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("reflect handle error messages and edge cases", () => {
  it("reports missing verb and verb-scoped usage errors with exact codes and messages", async () => {
    const missing = await cliErrorOf(() => handleReflect(ctxOf([]).context));
    expect([missing.code, missing.message]).toEqual([
      "usage.missing-argument",
      'expected "agboss reflect <summary|hotspots|anomalies|sample|score>" — see agboss help reflect',
    ]);

    const noWorkflow = await cliErrorOf(() =>
      handleReflect(ctxOf(["score"], { "max-spend": "1" }).context),
    );
    expect([noWorkflow.code, noWorkflow.message]).toEqual([
      "usage.missing-argument",
      "option --workflow <name> is required — see agboss help reflect score",
    ]);

    const noSpend = await cliErrorOf(() =>
      handleReflect(ctxOf(["score"], { workflow: "w" }).context),
    );
    expect([noSpend.code, noSpend.message]).toEqual([
      "usage.missing-argument",
      "judges cost money: option --max-spend <usd> is required — see agboss help reflect score",
    ]);

    const zeroTokens = await cliErrorOf(() =>
      handleReflect(
        ctxOf(["score"], { workflow: "w", "max-spend": "1", "max-tokens": "0" }).context,
      ),
    );
    expect([zeroTokens.code, zeroTokens.message]).toEqual([
      "usage.option-value",
      "a limit of 0 scores nothing — see agboss help reflect score",
    ]);

    const badSample = await cliErrorOf(() =>
      handleReflect(ctxOf(["score"], { workflow: "w", "max-spend": "1", sample: "0" }).context),
    );
    expect([badSample.code, badSample.message]).toEqual([
      "usage.option-value",
      'option --sample needs a number above 0 and up to 1, got "0" — see agboss help reflect score',
    ]);

    const badKey = await cliErrorOf(() =>
      handleReflect(
        ctxOf(["score"], { workflow: "w", "max-spend": "1", "idempotency-key": "" }).context,
      ),
    );
    expect(badKey.message).toContain("idempotency-key");
    expect(badKey.message).toContain("reflect score");
  });

  it("scopes summary, hotspots, anomalies, and sample errors and messages to each verb", async () => {
    const sumErr = await cliErrorOf(() =>
      handleReflect(ctxOf(["summary"], { since: "bad" }).context),
    );
    expect(sumErr.message).toContain("agboss help reflect summary");

    const hotErr = await cliErrorOf(() =>
      handleReflect(ctxOf(["hotspots"], { since: "bad" }).context),
    );
    expect(hotErr.message).toContain("agboss help reflect hotspots");

    const anomErr = await cliErrorOf(() =>
      handleReflect(ctxOf(["anomalies"], { since: "bad" }).context),
    );
    expect(anomErr.message).toContain("agboss help reflect anomalies");

    const sampArg = await cliErrorOf(() => handleReflect(ctxOf(["sample"]).context));
    expect(sampArg.message).toContain("agboss help reflect sample");
    expect(sampArg.message).toContain("executionId");

    mockSurface.reflection.getSample.mockResolvedValueOnce(undefined);
    const missingSample = await cliErrorOf(() => handleReflect(ctxOf(["sample", "e1"]).context));
    expect(missingSample.message).toBe(
      "no sample of this execution is kept in this tenant (e1): it went well, newer samples took its place, or it expired",
    );
    expect(missingSample.advice.hint).toBe("agboss reflect anomalies shows the kept samples");
  });

  it("passes sampleRate 1, prints equal judgeCalls/estimatedJudgeCalls, filters anomalies by workflow, and omits undefined stoppedBy", async () => {
    mockSurface.reflection.summarize.mockResolvedValueOnce({
      workflows: [
        {
          workflow: "w",
          totals: {
            totalRuns: 2,
            failedRuns: 0,
            totalSpendMicros: 1000,
            judgeCalls: 1,
            estimatedJudgeCalls: 1,
            judgeSpendMicros: 500,
            estimatedJudgeSpendMicros: 200,
          },
          durationMs: { p95: 10 },
        },
      ],
    });
    const sum = ctxOf(["summary"]);
    await handleReflect(sum.context);
    expect(sum.said[1]).toBe(
      "  its judges, apart from that: 1 calls, $0.0005; 1 of unknown cost, estimated $0.0002",
    );

    mockSurface.reflection.listAnomalies.mockResolvedValueOnce([]);
    await handleReflect(ctxOf(["anomalies"], { workflow: "my-wf" }).context);
    expect(mockSurface.reflection.listAnomalies).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: "my-wf" }),
    );

    mockSurface.reflection.scoreSample.mockResolvedValueOnce({
      passed: 1,
      failed: 0,
      noVerdict: 0,
      alreadyClaimed: 0,
      discarded: 0,
      spentUsd: 0.1,
      spentTokens: 10,
      stoppedBy: undefined,
    });
    const score = ctxOf(["score"], { workflow: "w", "max-spend": "1", sample: "1" });
    await handleReflect(score.context);
    expect(mockSurface.reflection.scoreSample).toHaveBeenCalledWith(
      expect.objectContaining({ sampleRate: 1 }),
    );
    expect(score.said).toHaveLength(1);
  });
});

describe("threads handle cancel vs other verbs error mapping", () => {
  it("maps CompensationFailed to thread.cancel-failed only for cancel", async () => {
    const comp = new ExecutionError.CompensationFailed({
      failures: [],
      cause: new Error("undo failed"),
    });
    mockSurface.cancelThread.mockRejectedValueOnce(comp);
    const cancelErr = await cliErrorOf(() =>
      handleThreads(ctxOf(["cancel", "t1"], { yes: true }).context),
    );
    expect(cancelErr.code).toBe("thread.cancel-failed");

    mockSurface.unpauseThread.mockRejectedValueOnce(comp);
    await expect(handleThreads(ctxOf(["unpause", "t1"]).context)).rejects.toBe(comp);
  });
});
