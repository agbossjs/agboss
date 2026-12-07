/**
 * #863 PR C: a whole run of a case of a suite of one node through the replay cache. The second run does not call the
 * node's model (a different script would fail it): it is `isReplayed`, spends nothing now and keeps the old cost as
 * `replayedFrom`; the runs 1..k are k entries; a changed manifest, case or run index runs live; a run that ended in an
 * error is never recorded; a cache with no ttl is not read.
 */
import { describe, expect, it } from "vitest";
import {
  CheckStatus,
  evalCase,
  EvalRunMode,
  EvalSuite,
  type EvalRunReport,
  type EvalRunResult,
} from "../../../src/eval/index.js";
import { runNodeSuite } from "../../../src/eval/run/node-run.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import { replayReportOf } from "../../../src/eval/replay/report.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";
import type { NodeScripts } from "../../../src/eval/run/node-types.js";
import { callTool, replyWith } from "../../../src/testing/index.js";
import {
  DeskAgent,
  DeskAnswerDto,
  EvalDeskApplication,
  GetOrderTool,
} from "../../flow/fixtures/eval-desk.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;
const EXECUTION = { userId: "eval-user-1" } as const;
const answer = (text: string) => replyWith(DeskAnswerDto, { text });
const digest = (char: string): string => char.repeat(64);

@EvalSuite({
  name: "desk-agent-replay-eval-suite",
  description: "The desk agent alone, replayed",
  target: DeskAgent,
  tenant: TENANT,
  execution: EXECUTION,
  cases: [
    evalCase({
      name: "where-is-order-7",
      input: "Where is order 7?",
      given: { tools: [{ tool: GetOrderTool, returns: [{ status: "shipped" }] }] },
      expected: { output: { text: "Order 7 shipped." } },
    }),
  ],
})
class DeskAgentReplayEvalSuite {}

const files = (): ReplayStore & { readonly files: Map<string, unknown> } => {
  const kept = new Map<string, unknown>();
  return {
    files: kept,
    read: (file) => kept.get(file),
    write: (file: string, entry: ReplayEntry | ReplayLast) => {
      kept.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
    },
  };
};

const sessionOf = (
  store: ReplayStore,
  over: Partial<EvalReplay> = {},
  manifest = replayManifestOf({ core: digest("a"), "code:desk-agent": digest("b") }),
): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => new Date(),
  store,
  caseIdentityOf: (_suite, name) => digest(name === "where-is-order-7" ? "c" : "d"),
  manifestOfNode: () => manifest,
  manifestOfStep: () => undefined,
  manifestOfJudge: () => undefined,
  decisions: [],
  ...over,
});

const lookUp = callTool(GetOrderTool, { orderId: "7" });
const scripted =
  (text: string) =>
  (node: NodeScripts): void => {
    node.mockModel(DeskAgent).thenReturn(lookUp, answer(text));
  };
const right = scripted("Order 7 shipped.");
const wrong = scripted("Lost, sorry.");

const runOf = (report: EvalRunReport, at = 0): EvalRunResult => {
  const run = report.cases[0]?.runResults[at];
  if (run === undefined) throw new Error("no run");
  return run;
};

describe("a run of a suite of one node through the replay cache", () => {
  it("the second run is the recorded one: no model is called, it is replayed, spends nothing and says what it had cost", async () => {
    const store = files();
    const replay = sessionOf(store);

    const first = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay,
      seams: { script: right },
    });
    // a model that would fail the case is scripted: a replay never reaches it
    const second = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay,
      seams: { script: wrong },
    });

    const live = runOf(first);
    const replayed = runOf(second);
    expect([live.passed, live.isReplayed]).toEqual([true, undefined]);
    expect([replayed.passed, replayed.isReplayed]).toEqual([true, true]);
    expect([replayed.executionUsd, replayed.totalUsd, replayed.executionTokens]).toEqual([0, 0, 0]);
    expect(replayed.replayedFrom).toMatchObject({ totalUsd: live.totalUsd });
    expect(replayed.checks.map((check) => check.isReplayed)).toEqual([true]);
    // one session over both runs: it counts the first run's live value and the second one's replay
    expect(first.replay).toMatchObject({ runs: { replayed: 0, live: 1 } });
    expect(second.replay).toMatchObject({
      runs: { replayed: 1, live: 1 },
      judges: { replayed: 0, live: 0 },
    });
  });

  it("a changed dependency runs live, and the report names it", async () => {
    const store = files();
    await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay: sessionOf(store),
      seams: { script: right },
    });
    const changed = sessionOf(
      store,
      {},
      replayManifestOf({
        core: digest("a"),
        "code:desk-agent": digest("9"),
        "tool:get-order-tool": digest("7"),
      }),
    );

    const report = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay: changed,
      seams: { script: wrong },
    });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.isReplayed).toBeUndefined();
    expect(run?.checks.find((check) => check.status === CheckStatus.Failed)?.check).toBe(
      "expected",
    );
    expect(report.replay?.decisions).toEqual([
      {
        kind: "run",
        case: "where-is-order-7",
        run: 1,
        outcome: "live",
        reason: "manifest",
        invalidations: ["code changed: desk-agent", "tool implementation added: get-order-tool"],
      },
    ]);
  });

  it("the runs 1..k are k entries: each replays its own sample", async () => {
    const store = files();
    const replay = sessionOf(store);
    const options = { replay, mode: EvalRunMode.StabilityMeasurement, runs: 2, metamorphic: false };

    await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      ...options,
      seams: { script: right },
    });
    const again = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      ...options,
      seams: { script: wrong },
    });

    expect([...store.files.keys()].filter((file) => file.startsWith("replay-run-"))).toHaveLength(
      2,
    );
    expect(again.cases[0]?.runResults.map((run) => [run.run, run.isReplayed, run.passed])).toEqual([
      [1, true, true],
      [2, true, true],
    ]);
  });

  it("a case whose identity cannot be established is live and writes nothing", async () => {
    const store = files();
    const replay = sessionOf(store, { caseIdentityOf: () => undefined });

    const report = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay,
      seams: { script: right },
    });

    expect(store.files.size).toBe(0);
    expect(report.replay?.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
  });

  it("a run that ended in an error is never recorded: a failed attempt is not a result", async () => {
    const store = files();
    const replay = sessionOf(store);

    const report = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, { replay });

    expect(report.cases[0]?.runResults[0]?.error).toBeDefined();
    expect(store.files.size).toBe(0);
    expect(report.replay?.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("a session with no ttl neither reads nor writes", async () => {
    const store = files();
    const replay = sessionOf(store, { ttlMs: 0 });

    await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      replay,
      seams: { script: right },
    });

    expect(store.files.size).toBe(0);
    expect(replayReportOf(replay, "desk-agent-replay-eval-suite").runs).toEqual({
      replayed: 0,
      live: 1,
    });
  });

  it("a run with no session has no replay in its report", async () => {
    const report = await runNodeSuite(EvalDeskApplication, DeskAgentReplayEvalSuite, {
      seams: { script: right },
    });

    expect(report.replay).toBeUndefined();
  });
});
