/**
 * #863: a model judge's verdict through the replay cache — keyed by the judge's manifest, the run and everything the judge
 * was shown; recorded only when the judge gave a verdict; replayed with no spend now and the old cost as telemetry.
 */
import { describe, expect, it } from "vitest";
import { usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { CheckStatus } from "../../../src/eval/suite/checks.js";
import { EvalCheckKind, type EvalCheckResult } from "../../../src/eval/run/report.js";
import type { JudgedTurn } from "../../../src/eval/run/judge-check.js";
import { ToolCallStatus, type ToolCallRecord } from "../../../src/flow/runtime/tool-calls.js";
import { RagCallMode } from "../../../src/flow/runtime/rag-calls.js";
import {
  judgedArtifactsDigestOf,
  judgeThroughReplay,
  markVerdict,
  storedVerdictOf,
} from "../../../src/eval/replay/judge-replay.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";

const digest = (char: string): string => char.repeat(64);

const store = (): ReplayStore & { readonly files: Map<string, unknown> } => {
  const files = new Map<string, unknown>();
  return {
    files,
    read: (file) => files.get(file),
    write: (file: string, entry: ReplayEntry | ReplayLast) => {
      files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
    },
  };
};

const sessionOf = (
  files: ReplayStore,
  judgeManifest = replayManifestOf({ "judge:grounded": digest("d") }),
): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => new Date("2026-12-05T12:00:00.000Z"),
  store: files,
  caseIdentityOf: () => digest("c"),
  manifestOfNode: () => undefined,
  manifestOfJudge: () => judgeManifest,
  decisions: [],
});

const stepOf = (component: string) =>
  asFixture<ToolCallRecord["step"]>({
    component: { name: component },
    nodeId: component,
    visitNumber: 1,
    toolLoopIteration: 1,
  });

const turnOf = (
  over: Partial<
    Pick<JudgedTurn, "finish" | "output" | "task" | "toolCalls" | "retrievals" | "history">
  > = {},
): JudgedTurn =>
  asFixture<JudgedTurn>({
    finish: { name: "desk-answer" },
    output: { text: "Order 7 shipped." },
    task: "start desk: where is order 7?",
    toolCalls: [],
    toolCallsByTurn: [],
    retrievals: [],
    history: [],
    ...over,
  });

const callOf = (over: Record<string, unknown> = {}): ToolCallRecord =>
  asFixture<ToolCallRecord>({
    step: stepOf("get-order-tool"),
    input: { id: 7 },
    output: "x",
    status: ToolCallStatus.Succeeded,
    isResultTruncated: false,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
    ...over,
  });

const verdict = (passed: boolean): EvalCheckResult =>
  markVerdict({
    check: "grounded",
    kind: EvalCheckKind.Judge,
    status: passed ? CheckStatus.Passed : CheckStatus.Failed,
    ...(passed ? {} : { reason: "not grounded" }),
    spentUsd: usd(0.25),
    spentTokens: 400,
  });

const ask = (replay: EvalReplay, run = 1) => ({
  replay,
  suite: "desk-eval-suite",
  caseName: "refund",
  run,
});

describe("judgeThroughReplay", () => {
  it("runs the judge once and replays its verdict for the same run and the same artifacts, spending nothing now", async () => {
    const files = store();
    const replay = sessionOf(files);
    let calls = 0;
    const live = (): Promise<EvalCheckResult> => {
      calls += 1;
      return Promise.resolve(verdict(true));
    };

    const first = await judgeThroughReplay(ask(replay), "grounded", turnOf(), live);
    const second = await judgeThroughReplay(ask(replay), "grounded", turnOf(), live);

    expect(calls).toBe(1);
    expect(first.spentUsd).toBe(0.25);
    expect(second).toEqual({
      check: "grounded",
      kind: EvalCheckKind.Judge,
      status: CheckStatus.Passed,
      isReplayed: true,
      replayedUsd: 0.25,
      replayedTokens: 400,
    });
    expect(second.spentUsd).toBeUndefined();
    expect(replay.decisions.map((one) => [one.outcome, one.savedUsd])).toEqual([
      ["live", undefined],
      ["replayed", 0.25],
    ]);
  });

  it("another output, task, tool call, retrieval or history is another verdict: the judge runs again", async () => {
    const files = store();
    const replay = sessionOf(files);
    let calls = 0;
    const live = (): Promise<EvalCheckResult> => {
      calls += 1;
      return Promise.resolve(verdict(true));
    };
    const base = turnOf();
    const others = [
      turnOf({ output: { text: "Order 7 is lost." } }),
      turnOf({ task: "start desk: where is order 8?" }),
      turnOf({ history: [{ start: "start a: 1", finish: "finish a: 2" }] }),
      turnOf({
        retrievals: [
          asFixture<JudgedTurn["retrievals"][number]>({
            rag: "docs",
            query: "q",
            results: [],
            mode: RagCallMode.Tool,
            agent: "desk",
          }),
        ],
      }),
      turnOf({ finish: asFixture<JudgedTurn["finish"]>({ name: "other-finish" }) }),
      turnOf({ toolCalls: [callOf()] }),
    ];

    await judgeThroughReplay(ask(replay), "grounded", base, live);
    for (const other of others) await judgeThroughReplay(ask(replay), "grounded", other, live);
    await judgeThroughReplay(ask(replay), "grounded", base, live);

    expect(calls).toBe(1 + others.length);
  });

  it("the verdicts of runs 1..k are k samples: the run is in the key", async () => {
    const files = store();
    const replay = sessionOf(files);
    const sequence = [true, false, true];
    let at = 0;
    const live = (): Promise<EvalCheckResult> => Promise.resolve(verdict(sequence[at++] ?? true));

    const firstPass: boolean[] = [];
    for (const run of [1, 2, 3])
      firstPass.push(
        (await judgeThroughReplay(ask(replay, run), "grounded", turnOf(), live)).status ===
          CheckStatus.Passed,
      );
    const secondPass: boolean[] = [];
    for (const run of [1, 2, 3])
      secondPass.push(
        (await judgeThroughReplay(ask(replay, run), "grounded", turnOf(), live)).status ===
          CheckStatus.Passed,
      );

    expect(firstPass).toEqual([true, false, true]);
    expect(secondPass).toEqual([true, false, true]);
    expect(at).toBe(3);
  });

  it("a changed judge (its surface, a hop's endpoint) is live, and the decision names what changed", async () => {
    const files = store();
    await judgeThroughReplay(ask(sessionOf(files)), "grounded", turnOf(), () =>
      Promise.resolve(verdict(true)),
    );
    const changed = sessionOf(
      files,
      replayManifestOf({ "judge:grounded": digest("d"), "endpoint:judge:grounded:0": digest("e") }),
    );

    const result = await judgeThroughReplay(ask(changed), "grounded", turnOf(), () =>
      Promise.resolve(verdict(false)),
    );

    expect(result.status).toBe(CheckStatus.Failed);
    expect(changed.decisions[0]).toMatchObject({
      outcome: "live",
      reason: "manifest",
      invalidations: [{ message: "transport endpoint added: judge:grounded:0" }],
    });
  });

  it("a judge that gave no verdict (it threw, or judged a turn it does not judge) is never recorded", async () => {
    const files = store();
    const replay = sessionOf(files);
    const failure: EvalCheckResult = {
      check: "grounded",
      kind: EvalCheckKind.Judge,
      status: CheckStatus.Failed,
      reason: "grounded threw: rate limited",
    };

    await judgeThroughReplay(ask(replay), "grounded", turnOf(), () => Promise.resolve(failure));

    expect(files.files.size).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("a turn the canonical form cannot say (a cycle) has no artifacts digest: the judge runs live, nothing is read or written", async () => {
    const files = store();
    const replay = sessionOf(files);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    const result = await judgeThroughReplay(
      ask(replay),
      "grounded",
      turnOf({ output: cyclic }),
      () => Promise.resolve(verdict(true)),
    );

    expect(result.status).toBe(CheckStatus.Passed);
    expect(files.files.size).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
  });

  it("a case whose identity cannot be established, or a judge with no manifest, is live", async () => {
    const files = store();
    const noCase: EvalReplay = { ...sessionOf(files), caseIdentityOf: () => undefined };
    const noJudge: EvalReplay = { ...sessionOf(files), manifestOfJudge: () => undefined };

    for (const replay of [noCase, noJudge]) {
      await judgeThroughReplay(ask(replay), "grounded", turnOf(), () =>
        Promise.resolve(verdict(true)),
      );
      expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
    }
    expect(files.files.size).toBe(0);
  });
});

describe("what is stored of a verdict", () => {
  it("is read back only as a verdict of a judge: another kind, status or extra field is not one", () => {
    const ok = { check: "g", kind: "judge", status: "passed", spentUsd: 0.1, spentTokens: 3 };

    expect(storedVerdictOf(ok)).toMatchObject({ check: "g", status: "passed" });
    expect(storedVerdictOf({ ...ok, kind: "trajectory" })).toBeUndefined();
    expect(storedVerdictOf({ ...ok, status: "skipped" })).toBeUndefined();
    expect(storedVerdictOf({ ...ok, isReplayed: true })).toBeUndefined();
    expect(storedVerdictOf("passed")).toBeUndefined();
  });

  it("the artifacts digest ignores the timestamps of a tool call and follows its input, output and status", () => {
    const digestOf = (over: Record<string, unknown>) =>
      judgedArtifactsDigestOf(turnOf({ toolCalls: [callOf(over)] }));

    expect(digestOf({})).toBe(
      digestOf({ startedAt: "2030-01-01T00:00:00.000Z", endedAt: "2030-01-01T00:00:09.000Z" }),
    );
    expect(digestOf({})).not.toBe(digestOf({ input: { id: 8 } }));
    expect(digestOf({})).not.toBe(digestOf({ output: "y" }));
    expect(digestOf({})).not.toBe(digestOf({ status: ToolCallStatus.Failed }));
    expect(digestOf({})).not.toBe(digestOf({ isResultTruncated: true }));
  });
});
