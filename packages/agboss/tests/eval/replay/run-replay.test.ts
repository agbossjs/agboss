/**
 * #863: a whole run through the session — a recorded run is read back only as a live run, replayed with its cost kept apart
 * (checks and tokens included), and a case with no identity is keyed by nothing and run live.
 */
import { describe, expect, it } from "vitest";
import { usd } from "../../../src/units/index.js";
import { CheckStatus } from "../../../src/eval/suite/checks.js";
import { EvalCheckKind, type EvalRunResult } from "../../../src/eval/run/report.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import { runAskOf, runThroughReplay } from "../../../src/eval/replay/run-replay.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import type { EvalReplay } from "../../../src/eval/replay/session.js";

const digest = (char: string): string => char.repeat(64);
const manifest = replayManifestOf({ core: digest("a") });

const files = new Map<string, unknown>();
const session = (identity: string | undefined): EvalReplay => ({
  ttlMs: 60_000,
  now: () => new Date("2026-12-05T12:00:00.000Z"),
  store: {
    read: (file) => files.get(file),
    write: (file: string, entry: ReplayEntry | ReplayLast) => {
      files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
    },
  },
  caseIdentityOf: () => identity,
  manifestOfNode: () => manifest,
  manifestOfStep: () => undefined,
  manifestOfJudge: () => undefined,
  decisions: [],
});

const result = (over: Partial<EvalRunResult> = {}): EvalRunResult => ({
  run: 1,
  threadId: "t",
  passed: true,
  checks: [
    {
      check: "variants",
      kind: EvalCheckKind.Metamorphic,
      status: CheckStatus.Passed,
      spentUsd: usd(0.125),
      spentTokens: 30,
    },
    { check: "expected", kind: EvalCheckKind.Tools, status: CheckStatus.Passed },
  ],
  executionUsd: usd(0.5),
  judgeUsd: usd(0.25),
  totalUsd: usd(0.75),
  executionTokens: 70,
  ...over,
});

const ask = (replay: EvalReplay, run = 1) => ({ replay, suite: "s", caseName: "c", run });

describe("runThroughReplay", () => {
  it("replays a recorded run as this run's: no spend now, its cost and its tokens kept, each check marked with its own cost", async () => {
    files.clear();
    const replay = session(digest("c"));
    await runThroughReplay(ask(replay), () => Promise.resolve(result()));

    const again = await runThroughReplay(ask(replay), () => Promise.reject(new Error("ran")));

    expect(again).toMatchObject({
      run: 1,
      isReplayed: true,
      executionUsd: 0,
      judgeUsd: 0,
      totalUsd: 0,
      executionTokens: 0,
      replayedFrom: {
        executionUsd: 0.5,
        judgeUsd: 0.25,
        totalUsd: 0.75,
        executionTokens: 100,
        recordedAt: "2026-12-05T12:00:00.000Z",
      },
    });
    expect(again.checks).toStrictEqual([
      {
        check: "variants",
        kind: EvalCheckKind.Metamorphic,
        status: CheckStatus.Passed,
        isReplayed: true,
        replayedUsd: 0.125,
        replayedTokens: 30,
      },
      {
        check: "expected",
        kind: EvalCheckKind.Tools,
        status: CheckStatus.Passed,
        isReplayed: true,
      },
    ]);
    expect(replay.decisions.at(-1)).toMatchObject({
      outcome: "replayed",
      savedUsd: 0.75,
      savedTokens: 100,
    });
  });

  it("takes the tokens of a run that kept none, and the run's own number for a later one", async () => {
    files.clear();
    const replay = session(digest("c"));
    await runThroughReplay(ask(replay, 2), () =>
      Promise.resolve(result({ run: 2, executionTokens: undefined })),
    );

    const again = await runThroughReplay(ask(replay, 2), () => Promise.reject(new Error("ran")));

    expect(again.run).toBe(2);
    expect(again.replayedFrom?.executionTokens).toBe(30);
  });

  it("an entry whose payload says it was replayed is not one this code wrote: it runs live", async () => {
    files.clear();
    const replay = session(digest("c"));
    await runThroughReplay(ask(replay), () => Promise.resolve(result({ isReplayed: true })));

    const again = await runThroughReplay(ask(replay), () =>
      Promise.resolve(result({ threadId: "fresh" })),
    );

    expect(again.threadId).toBe("fresh");
    expect(again.isReplayed).toBeUndefined();
  });

  it("a case with no identity is keyed by nothing: live, unpinned, and nothing is written", async () => {
    files.clear();
    const replay = session(undefined);

    const done = await runThroughReplay(ask(replay), () => Promise.resolve(result()));

    expect(done.isReplayed).toBeUndefined();
    expect(files.size).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
    expect(runAskOf(ask(replay)).keyParts).toBeUndefined();
  });

  it("reads a stored payload only as a live run: not a run, nothing, and a run that says it was replayed are none", () => {
    const one = runAskOf(ask(session(digest("c"))));

    expect(one.payloadOf({})).toBeUndefined();
    expect(one.payloadOf("text")).toBeUndefined();
    expect(one.payloadOf(result({ isReplayed: true }))).toBeUndefined();
    expect(one.payloadOf(JSON.parse(JSON.stringify(result())))).toMatchObject({
      run: 1,
      passed: true,
    });
  });

  it("is asked with its key: the run, the visit and the case's identity; costs what the run cost; keeps a run with no error only", () => {
    const replay = session(digest("c"));
    const one = runAskOf({ ...ask(replay, 3), variantIndex: 2 });

    expect(one.keyParts).toMatchObject({
      kind: "run",
      suite: "s",
      caseName: "c",
      caseIdentity: digest("c"),
      judge: null,
      artifacts: null,
      node: null,
      stepInputDigest: null,
      runIndex: 3,
      variantIndex: 2,
      visitNumber: 1,
    });
    expect(runAskOf(ask(replay)).keyParts?.variantIndex).toBeNull();
    expect(one.costOf(result())).toEqual({ usd: 0.75, tokens: 100 });
    expect(one.costOf(result({ executionTokens: undefined }))).toEqual({ usd: 0.75, tokens: 30 });
    expect(one.isRecordable(result())).toBe(true);
    expect(one.isRecordable(result({ error: { code: "x", message: "y" } }))).toBe(false);
    expect(one.decision).toEqual({ kind: "run", suite: "s", caseName: "c", run: 3 });
  });
});
