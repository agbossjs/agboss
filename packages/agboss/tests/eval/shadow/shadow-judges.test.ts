/**
 * #726 (from #1477) — `--judges`: the eval suites' judges of a replayed start on both sides. A code judge and a scripted
 * declarative model judge on production's output and the candidate's: where both finished each gives a verdict on both
 * sides (production refunded, the candidate skips the refund → the model judge passes the one and fails the other); a
 * candidate that failed, left its world or reached a finish the judge does not judge gives no verdict; a judge that
 * throws gives none; the judges' model calls are charged to the shared cap.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import { usd } from "../../../src/units/index.js";
import type { AppDeps } from "../../../src/app/app-deps.js";
import { ExecutionStatus, type ExecutionOutput } from "../../../src/app/types.js";
import { bareRecordOf, ComponentKind } from "../../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../../src/infrastructure/execution-history-types.js";
import { EvalStoreError } from "../../../src/eval/run/store-not-isolated-error.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { shadowReplay, type ShadowReplayRun } from "../../../src/eval/shadow/shadow-replay.js";
import { builtForEvalOf } from "../../../src/eval/run/attempt-isolation.js";
import { criterionLoaderOf } from "../../../src/eval/judge-gate/judge-world.js";
import {
  ShadowJudgeOutcome,
  candidateTurnOf,
  judgedReplay,
  keptTurnOf,
  type ShadowJudge,
} from "../../../src/eval/shadow/shadow-judges.js";
import type { ShadowReplay } from "../../../src/eval/shadow/shadow-kinds.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { historyRecordOf } from "../fixtures/history-records.js";
import { ShadowReplayApplication } from "./fixtures/shadow.application.js";
import {
  ShadowAnsweredJudge,
  ShadowBrokenJudge,
  ShadowRefundedJudge,
} from "./fixtures/shadow-judges.js";
import { shadowWorld } from "./fixtures/shadow-model.js";
import { one, productionEnv, productionExport } from "./world.js";

const START = "shadow-desk-workflow-start";
const CASES = ["normal", "refund", "route", "error", "boundary", "resolved", "rogue", "socket"];

let world: { readonly dir: string; readonly file: string };
let records: ExecutionHistoryRecord[];

beforeAll(async () => {
  world = await productionExport(CASES.map((name) => one(name, name)(0)));
  records = readFileSync(world.file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
}, 60_000);

afterAll(() => {
  Object.assign(shadowWorld, { modelUrl: "" });
});

const JUDGES: readonly ShadowJudge[] = [
  { judge: ShadowAnsweredJudge },
  { judge: ShadowRefundedJudge },
  { judge: ShadowBrokenJudge },
];

const replayed = (
  judges: ReadonlyMap<string, readonly ShadowJudge[]> | undefined,
  meter = new SpendMeter({ maxSpendUsd: usd(10) }),
): Promise<ShadowReplayRun> =>
  shadowReplay({
    application: ShadowReplayApplication,
    build: { profile: "next", processEnv: productionEnv(world.dir) },
    records,
    limit: 100,
    sample: 1,
    concurrency: 1,
    meter,
    ...(judges === undefined ? {} : { judges }),
  });

function replayOf(run: ShadowReplayRun, name: string): ShadowReplay {
  const record = records.find((found) => found.threadId === `t-${name}-0`);
  const found = run.replays.find((replay) => replay.executionId === record?.executionId);
  if (found === undefined) throw new Error(`no replay of ${name}`);
  return found;
}

const { Passed, Failed, NoVerdict } = ShadowJudgeOutcome;
const verdicts = (kept: readonly ShadowJudgeOutcome[], candidate: readonly ShadowJudgeOutcome[]) =>
  ["shadow-answered-judge", "shadow-refunded-judge", "shadow-broken-judge"].map((judge, index) => ({
    judge,
    kept: kept[index],
    candidate: candidate[index],
  }));

/** Two model judge calls of 1000 + 100 tokens on `shadow/prod` ($1 per million). */
const TWO_JUDGE_CALLS = { usd: 0.0022, tokens: 2200 };

describe("#726: shadow-replay --judges", () => {
  it("judges both sides where both finished: the model judge passes production's refund and fails the candidate's answer", async () => {
    const meter = new SpendMeter({ maxSpendUsd: usd(10) });
    const run = await replayed(new Map([[START, JUDGES]]), meter);

    expect(replayOf(run, "normal").judges).toEqual(
      verdicts([Passed, Failed, NoVerdict], [Passed, Failed, NoVerdict]),
    );
    expect(replayOf(run, "refund").judges).toEqual(
      verdicts([Passed, Passed, NoVerdict], [Passed, Failed, NoVerdict]),
    );
    expect(replayOf(run, "normal").judgeSpend?.tokens).toBe(TWO_JUDGE_CALLS.tokens);
    expect(replayOf(run, "normal").judgeSpend?.usd).toBeCloseTo(TWO_JUDGE_CALLS.usd, 10);
    // the cap counts the candidates and the judges
    const spent = run.replays.reduce(
      (sum, replay) => sum + replay.candidate.usd + (replay.judgeSpend?.usd ?? 0),
      0,
    );
    expect(meter.report().spentUsd).toBeCloseTo(spent, 10);
    expect(meter.report().spentTokens).toBe(
      run.replays.reduce(
        (sum, replay) => sum + replay.candidate.tokens + (replay.judgeSpend?.tokens ?? 0),
        0,
      ),
    );
  });

  it("gives no verdict on a side that did not finish, left its world, or reached a finish the judge does not judge", async () => {
    const run = await replayed(new Map([[START, JUDGES]]));
    const none = verdicts([NoVerdict, NoVerdict, NoVerdict], [NoVerdict, NoVerdict, NoVerdict]);

    expect(replayOf(run, "error").judges).toEqual(none);
    expect(replayOf(run, "error").judgeSpend).toEqual({ usd: 0, tokens: 0 });
    expect(replayOf(run, "boundary").judges).toEqual(none);
    // a candidate that reached the network was halted there: never judged, whatever it ended with
    expect(replayOf(run, "rogue").judges).toEqual(none);
    expect(replayOf(run, "socket").judges).toEqual(none);
    // production failed, the candidate handed over: no kept answer to compare with
    expect(replayOf(run, "resolved").judges).toEqual(none);
    // the candidate handed over: a finish whose output these judges do not judge
    expect(replayOf(run, "route").judges).toEqual(
      verdicts([Passed, Failed, NoVerdict], [NoVerdict, NoVerdict, NoVerdict]),
    );
    // the kept side was judged (one model call), the candidate's never reached a model
    expect(replayOf(run, "route").judgeSpend?.tokens).toBe(1100);
  });

  it("judges nothing without --judges, nor a start no suite judges", async () => {
    const without = await replayed(undefined);
    const other = await replayed(new Map([["another-workflow-start", JUDGES]]));
    const empty = await replayed(new Map([[START, []]]));

    for (const run of [without, other, empty])
      for (const replay of run.replays) {
        expect("judges" in replay).toBe(false);
        expect("judgeSpend" in replay).toBe(false);
      }
  });
});

describe("#726: a replay is judged only where both sides finished", () => {
  it("judges neither side when production did not finish, and costs nothing", async () => {
    const built = await builtForEvalOf(ShadowReplayApplication, {
      processEnv: productionEnv(world.dir),
    });
    try {
      const [workflow] = built.workflows;
      if (workflow === undefined) throw new Error("the desk is built");
      const finished = records.find((one) => one.threadId === "t-normal-0");
      const turn = finished === undefined ? undefined : keptTurnOf(finished);
      const judges = [{ judge: ShadowAnsweredJudge }];
      const judgeWorld = {
        deps: workflow.deps,
        loader: criterionLoaderOf(built.assembled, workflow.deps.config.name, {})(),
      };

      // the yardstick: the same judge passes the same answer when both sides have it
      expect(
        (await judgedReplay(judgeWorld, judges, { kept: turn, candidate: turn })).verdicts,
      ).toEqual([{ judge: "shadow-answered-judge", kept: Passed, candidate: Passed }]);
      expect(await judgedReplay(judgeWorld, judges, { kept: undefined, candidate: turn })).toEqual({
        verdicts: [{ judge: "shadow-answered-judge", kept: NoVerdict, candidate: NoVerdict }],
        usd: 0,
        tokens: 0,
      });

      // a judge that would reach a store of the application's (#1609) is refused, not told as no verdict
      const refusal = new EvalStoreError({ component: "J", store: "S", how: "injects S" });
      const container = {
        get: () => {
          throw refusal;
        },
      };
      const refusing = { ...judgeWorld, deps: { ...workflow.deps, container } } as never;
      await expect(judgedReplay(refusing, judges, { kept: turn, candidate: turn })).rejects.toBe(
        refusal,
      );
    } finally {
      await built.app.close();
    }
  });
});

describe("#726: what a judge reads of each side", () => {
  const deps = asFixture<AppDeps>({ graph: { nodes: new Map() } });
  const finish = bareRecordOf("desk-workflow-finish", ComponentKind.WorkflowFinish);
  const kept = historyRecordOf("e1", {
    status: ExecutionHistoryStatus.Finished,
    finish,
    output: { text: "kept" },
  });

  it("reads a kept execution only when it finished", () => {
    expect(keptTurnOf(kept)).toMatchObject({ executionId: "e1", output: { text: "kept" }, finish });
    expect(keptTurnOf({ ...kept, status: ExecutionHistoryStatus.Failed })).toBeUndefined();
    expect(keptTurnOf({ ...kept, finish: undefined })).toBeUndefined();
  });

  it("reads the candidate's own record when it keeps one, else its finished output on the kept task line", async () => {
    const recorded = historyRecordOf("c1", {
      status: ExecutionHistoryStatus.Finished,
      finish,
      output: { text: "recorded" },
    });
    expect(await candidateTurnOf(deps, kept, recorded, undefined)).toMatchObject({
      executionId: "c1",
      output: { text: "recorded" },
    });
    const calls = [{ id: "call" }];
    const retrievals = [{ id: "search" }];
    const output = asFixture<ExecutionOutput>({
      status: ExecutionStatus.Finished,
      executionId: "c2",
      threadId: "thread-c",
      finish,
      output: { text: "answered" },
      toolCalls: calls,
      retrievals,
    });
    expect(await candidateTurnOf(deps, kept, undefined, output)).toEqual({
      executionId: "c2",
      threadId: "thread-c",
      values: keptTurnOf(kept)?.values,
      finish,
      output: { text: "answered" },
      task: keptTurnOf(kept)?.task,
      toolCalls: calls,
      toolCallsByTurn: [{ turn: 0, calls }],
      retrievals,
      history: [],
    });
    const paused = asFixture<ExecutionOutput>({ ...output, status: ExecutionStatus.Paused });
    expect(await candidateTurnOf(deps, kept, undefined, paused)).toBeUndefined();
    expect(await candidateTurnOf(deps, kept, undefined, undefined)).toBeUndefined();
  });
});
