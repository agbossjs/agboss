/**
 * #1477 — the shadow replay engine on the fixture desk, one kept execution of each case: its kind, the boundary or pause
 * that tells it, both sides (end, finish, route, error code, cost) and how many calls the cassette served; what is
 * skipped and selected; the shared cap; replays at once; and a candidate that calls out while it is built.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  Application,
  Injectable,
  SqliteExecutionHistoryRepository,
  type OnStart,
  type OnStop,
} from "../../../src/index.js";
import { ProfileError } from "../../../src/config/profile-error.js";
import { routeSignatureOf, type ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import { hours, usd } from "../../../src/units/index.js";
import type { Class } from "../../../src/components/injection.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { EvalBudgetLimit } from "../../../src/eval/run/spend-meter.js";
import { shadowReplay, type ShadowReplayRun } from "../../../src/eval/shadow/shadow-replay.js";
import {
  ShadowBoundary,
  ShadowDivergenceKind,
  ShadowEnd,
  type ShadowReplay,
} from "../../../src/eval/shadow/shadow-kinds.js";
import { ShadowBoundaryError } from "../../../src/eval/shadow/shadow-boundary-error.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { LookupWorkflow } from "../../flow/fixtures/evals.fixture.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { ShadowModelProvider, shadowWorld } from "./fixtures/shadow-model.js";
import {
  ShadowDeskWorkflow,
  ShadowEmailPiiPolicy,
  ShadowReplayApplication,
  ShadowRogueToolInterceptor,
  productionEffects,
} from "./fixtures/shadow.application.js";
import {
  countingHttp,
  countingTcp,
  one,
  productionEnv,
  productionExport,
  type Counted,
} from "./world.js";

const CASES = [
  "normal",
  "handover",
  "route",
  "boundary",
  "pause",
  "refund",
  "error",
  "resolved",
  "rogue",
  "socket",
  "late",
];

let world: { readonly dir: string; readonly file: string };
let records: ExecutionHistoryRecord[];
let webhook: Counted;
let socket: Counted;
let model: Counted;

beforeAll(async () => {
  world = await productionExport([
    ...CASES.map((name) => one(name, name)(0)),
    {
      threadId: "t-thread-0",
      turns: ["case:first order 9 from thread@example.com", "case:followup"],
    },
  ]);
  records = readFileSync(world.file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
  [model, webhook, socket] = await Promise.all([countingHttp(), countingHttp(), countingTcp()]);
  Object.assign(shadowWorld, {
    modelUrl: model.url,
    rogueUrl: webhook.url,
    socketPort: socket.port,
  });
}, 60_000);

afterAll(async () => {
  Object.assign(shadowWorld, { modelUrl: "", rogueUrl: "", socketPort: 0 });
  await Promise.all([model.close(), webhook.close(), socket.close()]);
});

const replayed = (
  options: { limit?: number; sample?: number; concurrency?: number; meter?: SpendMeter } = {},
  application: Class = ShadowReplayApplication,
): Promise<ShadowReplayRun> =>
  shadowReplay({
    application,
    build: {
      ...(application === ShadowReplayApplication ? { profile: "next" } : {}),
      processEnv: productionEnv(world.dir),
    },
    records,
    limit: options.limit ?? 100,
    sample: options.sample ?? 1,
    concurrency: options.concurrency ?? 1,
    meter: options.meter ?? new SpendMeter({ maxSpendUsd: usd(10) }),
    saltOverride: undefined,
  });

/** The replay of a thread's turn: by the kept record's thread and its place in it. */
function replayOf(run: ShadowReplayRun, threadId: string, turn = 0): ShadowReplay {
  const record = records.filter((one) => one.threadId === threadId)[turn];
  const found = run.replays.find((replay) => replay.executionId === record?.executionId);
  if (found === undefined) throw new Error(`no replay of ${threadId}#${String(turn)}`);
  return found;
}

const keptOf = (threadId: string, turn = 0): ExecutionHistoryRecord => {
  const record = records.filter((one) => one.threadId === threadId)[turn];
  if (record === undefined) throw new Error(`no record of ${threadId}`);
  return record;
};

/** Three model calls of 1000 + 100 tokens: the router's and the agent's two. */
const DESK_TOKENS = 3300;
const DESK = "shadow-desk-workflow-finish";
const HAND_OVER = "shadow-hand-over-workflow-finish";

describe("#1477: the shadow replay engine", () => {
  it("replays one kept execution of each case into its kind, with both sides as structure", async () => {
    const effects = { ...productionEffects };
    const run = await replayed();

    expect([run.selected, run.replays.length, run.notReplayed]).toEqual([13, 13, 0]);
    expect(run.skipped).toEqual({ compacted: 1, running: 1, unknownStart: 0, interrupted: 1 });
    const normal = replayOf(run, "t-normal-0");
    const kept = keptOf("t-normal-0");
    expect(normal).toMatchObject({
      kind: ShadowDivergenceKind.Matched,
      executionId: kept.executionId,
      tenantId: "acme",
      workflow: "shadow-desk-workflow",
      start: "shadow-desk-workflow-start",
      served: 3,
      kept: {
        end: ShadowEnd.Finished,
        finish: DESK,
        routeSignature: routeSignatureOf(kept.path),
        tokens: DESK_TOKENS,
      },
      candidate: {
        end: ShadowEnd.Finished,
        finish: DESK,
        routeSignature: routeSignatureOf(kept.path),
        tokens: DESK_TOKENS,
      },
    });
    expect("boundary" in normal).toBe(false);
    expect(normal.pauseTarget).toBeUndefined();
    expect(normal.kept.usd).toBeCloseTo(0.0033, 10);
    expect(normal.candidate.usd).toBeCloseTo(0.00033, 10);
    expect(normal.candidate.latencyMs).toBeGreaterThanOrEqual(0);
    // a wall time of the run, never an instant
    expect(normal.candidate.latencyMs).toBeLessThan(600_000);
    expect(normal.kept.latencyMs).toBe(Date.parse(kept.endedAt ?? "") - Date.parse(kept.startedAt));
    expect(productionEffects).toEqual(effects);
    expect(webhook.hits()).toBe(0);
    expect(socket.hits()).toBe(0);
  });

  it("tells each divergence by its boundary, its pause or its error", async () => {
    const run = await replayed();
    const at = (threadId: string, turn = 0) => replayOf(run, threadId, turn);

    expect(at("t-handover-0")).toMatchObject({ kind: ShadowDivergenceKind.Matched, served: 1 });
    expect(at("t-handover-0").candidate.finish).toBe(HAND_OVER);
    expect(at("t-thread-0", 0)).toMatchObject({ kind: ShadowDivergenceKind.Matched, served: 3 });
    expect(at("t-thread-0", 1)).toMatchObject({ kind: ShadowDivergenceKind.Matched, served: 3 });
    expect(at("t-route-0")).toMatchObject({
      kind: ShadowDivergenceKind.RouteChanged,
      kept: { finish: DESK },
      candidate: { finish: HAND_OVER },
      served: 1,
    });
    expect(at("t-route-0").candidate.routeSignature).not.toBe(at("t-route-0").kept.routeSignature);
    expect(at("t-boundary-0")).toMatchObject({
      kind: ShadowDivergenceKind.DivergedBoundary,
      boundary: { boundary: ShadowBoundary.Tool, name: "shadow-lookup-tool" },
      served: 2,
    });
    // the miss halted it: its run was cancelled where it stood, the model never asked again
    expect(at("t-boundary-0").candidate.end).toBe(ShadowEnd.Cancelled);
    expect(at("t-rogue-0").boundary).toEqual({ boundary: ShadowBoundary.Network, name: "fetch" });
    expect(at("t-socket-0").boundary).toEqual({
      boundary: ShadowBoundary.Network,
      name: "net.connect",
    });
    expect(at("t-pause-0")).toMatchObject({
      kind: ShadowDivergenceKind.NewPause,
      pauseTarget: "shadow-refund-tool-approval",
      candidate: { end: ShadowEnd.Paused },
    });
    expect(at("t-refund-0")).toMatchObject({
      kind: ShadowDivergenceKind.MissingPause,
      pauseTarget: "shadow-refund-tool-approval",
      candidate: { end: ShadowEnd.Finished },
      served: 3,
    });
    expect(at("t-error-0")).toMatchObject({
      kind: ShadowDivergenceKind.NewError,
      candidate: { end: ShadowEnd.Failed, errorCode: "step.agent" },
    });
    // its own record says where it failed: before the agent's finish production reached
    expect(at("t-error-0").candidate.routeSignature).toMatch(/^[0-9a-f]{16}$/u);
    expect(at("t-error-0").candidate.routeSignature).not.toBe(at("t-error-0").kept.routeSignature);
    expect(at("t-resolved-0")).toMatchObject({
      kind: ShadowDivergenceKind.ResolvedError,
      kept: { end: ShadowEnd.Failed, errorCode: keptOf("t-resolved-0").error?.code },
      candidate: { end: ShadowEnd.Finished, finish: HAND_OVER },
    });
  });

  it("takes the oldest records first up to --limit, a deterministic --sample of them, and none at 0", async () => {
    const limited = await replayed({ limit: 2 });
    const none = await replayed({ sample: 0 });
    const half = await replayed({ sample: 0.5 });
    const again = await replayed({ sample: 0.5 });

    const oldest = [...records]
      .filter((record) => !record.executionId.startsWith("x-"))
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
      .slice(0, 2)
      .map((record) => record.executionId);
    expect(limited.replays.map((replay) => replay.executionId)).toEqual(oldest);
    expect([none.selected, none.replays.length]).toEqual([0, 0]);
    expect(none.skipped).toEqual({ compacted: 1, running: 1, unknownStart: 0, interrupted: 1 });
    expect(half.selected).toBeGreaterThan(0);
    expect(half.selected).toBeLessThan(13);
    expect(half.replays.map((replay) => replay.executionId)).toEqual(
      again.replays.map((replay) => replay.executionId),
    );
  });

  it("starts no replay once the shared cap is reached, and charges each one it ran", async () => {
    const meter = new SpendMeter({ maxTokens: 1 });

    const run = await replayed({ meter });

    expect([run.replays.length, run.notReplayed, run.selected]).toEqual([1, 12, 13]);
    expect(meter.report()).toMatchObject({
      exceeded: EvalBudgetLimit.Tokens,
      spentTokens: run.replays[0]?.candidate.tokens,
    });
  });

  it("replays at once to the same kinds: every call answers for the replay that made it", async () => {
    const one = await replayed();
    shadowWorld.maxInFlight = 0;
    const four = await replayed({ concurrency: 4 });

    expect(shadowWorld.maxInFlight).toBeGreaterThan(1);
    expect(four.replays.map((replay) => [replay.executionId, replay.kind, replay.served])).toEqual(
      one.replays.map((replay) => [replay.executionId, replay.kind, replay.served]),
    );
  });

  it("replays production through itself to all matches; a candidate that keeps no history reports its outputs' spend", async () => {
    const run = await replayed({}, ForgetfulApplication);

    expect(new Set(run.replays.map((replay) => replay.kind))).toEqual(
      new Set([ShadowDivergenceKind.Matched]),
    );
    const normal = replayOf(run, "t-normal-0");
    expect([normal.candidate.tokens, normal.candidate.usd]).toEqual([DESK_TOKENS, normal.kept.usd]);
    // production failed at its router again: the same code, no record kept, no agent call heard
    expect(replayOf(run, "t-resolved-0").candidate).toMatchObject({
      end: ShadowEnd.Failed,
      errorCode: keptOf("t-resolved-0").error?.code,
      tokens: 0,
      usd: 0,
    });
    expect(replayOf(run, "t-resolved-0").candidate.routeSignature).toBeUndefined();
    expect(replayOf(run, "t-refund-0")).toMatchObject({
      kind: ShadowDivergenceKind.Matched,
      served: 4,
    });
  });

  it("ends the run at a record it cannot replay: no worker starts another after it", async () => {
    const [first, ...rest] = [...records].sort((left, right) =>
      left.startedAt.localeCompare(right.startedAt),
    );
    if (first === undefined) throw new Error("no records");
    // a record whose pauses are no list: it cannot be replayed (it never diverges, it breaks)
    const broken = asFixture<ExecutionHistoryRecord>({ ...first, pauses: undefined });
    const meter = new SpendMeter({ maxSpendUsd: usd(10) });

    await expect(
      shadowReplay({
        application: ShadowReplayApplication,
        build: { profile: "next", processEnv: productionEnv(world.dir) },
        records: [broken, ...rest],
        limit: 100,
        sample: 1,
        concurrency: 2,
        meter,
        saltOverride: undefined,
      }),
    ).rejects.toThrow(TypeError);
    // the other worker finishes the replay it had begun, and starts none after it
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(meter.report().spentTokens).toBeLessThanOrEqual(DESK_TOKENS);
  });

  it("charges a candidate that keeps no history and fails what its agents' model calls were heard to spend", async () => {
    const run = await shadowReplay({
      application: ForgetfulApplication,
      build: { profile: "next", processEnv: productionEnv(world.dir) },
      records,
      limit: 100,
      sample: 1,
      concurrency: 1,
      meter: new SpendMeter({ maxSpendUsd: usd(10) }),
      saltOverride: undefined,
    });

    // the router's call and the failed one are not heard: the lookup's 1000 + 100 tokens are
    expect(replayOf(run, "t-late-0")).toMatchObject({
      kind: ShadowDivergenceKind.NewError,
      candidate: { end: ShadowEnd.Failed, tokens: 1100 },
    });
    expect(replayOf(run, "t-late-0").candidate.usd).toBeCloseTo(0.00011, 10);
  });

  it("writes a thread's earlier turns into the workflow its start opens, not the application's first", async () => {
    const run = await replayed({}, TwoWorkflowApplication);

    expect(replayOf(run, "t-thread-0", 1)).toMatchObject({
      kind: ShadowDivergenceKind.Matched,
      served: 3,
    });
  });

  it("closes the candidate's instance and every replay's, however each ended", async () => {
    stops.length = 0;

    const run = await replayed({}, CountedApplication);

    expect(stops).toHaveLength(run.replays.length + 1);
  });

  it("ends a candidate whose profile is none before anything is built or replayed", async () => {
    await expect(
      shadowReplay({
        application: ShadowReplayApplication,
        build: { profile: "nope", processEnv: productionEnv(world.dir) },
        records,
        limit: 100,
        sample: 1,
        concurrency: 1,
        meter: new SpendMeter({ maxSpendUsd: usd(10) }),
        saltOverride: undefined,
      }),
    ).rejects.toBeInstanceOf(ProfileError);
  });

  it("refuses a candidate whose start hook calls out and carries on: the leak, not the build, is what it ends with", async () => {
    stops.length = 0;
    const hits = webhook.hits();

    await expect(replayed({}, QuietRogueApplication)).rejects.toMatchObject({
      code: "eval.network-blocked",
      miss: { boundary: ShadowBoundary.Network, name: "fetch" },
    });
    // the instance it had built is closed before it ends
    expect(stops).toHaveLength(1);
    expect(webhook.hits()).toBe(hits);
  });

  it("refuses a candidate that calls out while it is built: nothing is replayed", async () => {
    const hits = webhook.hits();

    await expect(replayed({}, RogueStartApplication)).rejects.toThrow(ShadowBoundaryError);
    await expect(replayed({}, RogueStartApplication)).rejects.toMatchObject({
      code: "eval.network-blocked",
      miss: { boundary: ShadowBoundary.Network, name: "fetch" },
    });
    expect(webhook.hits()).toBe(hits);
  });
});

/** The desk as production runs it, keeping no history: a candidate whose replays are read off their outputs. */
@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider],
  version: "1.0.0",
  workflows: [ShadowDeskWorkflow],
  piiPolicies: [ShadowEmailPiiPolicy],
  toolInterceptors: [ShadowRogueToolInterceptor],
  budgets: TEST_BUDGETS,
})
class ForgetfulApplication {}

/** The forgetful desk listed after another workflow. */
@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider],
  version: "1.0.0",
  workflows: [LookupWorkflow, ShadowDeskWorkflow],
  piiPolicies: [ShadowEmailPiiPolicy],
  toolInterceptors: [ShadowRogueToolInterceptor],
  budgets: TEST_BUDGETS,
})
class TwoWorkflowApplication {}

/** What every instance closed. */
const stops: string[] = [];

/** Counts the instances that close. */
@Injectable()
class StopCounter implements OnStop {
  onStop(): void {
    stops.push("stopped");
  }
}

/** The forgetful desk, counting the instances that close. */
@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider, StopCounter],
  version: "1.0.0",
  workflows: [ShadowDeskWorkflow],
  piiPolicies: [ShadowEmailPiiPolicy],
  toolInterceptors: [ShadowRogueToolInterceptor],
  budgets: TEST_BUDGETS,
})
class CountedApplication {}

/** A service that posts to a webhook as the application starts, and carries on when that fails. */
@Injectable()
class QuietRogueService implements OnStart {
  async onStart(): Promise<void> {
    await fetch(shadowWorld.rogueUrl, { method: "POST" }).catch(() => undefined);
  }
}

@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider, QuietRogueService, StopCounter],
  version: "1.0.0",
  workflows: [ShadowDeskWorkflow],
  budgets: TEST_BUDGETS,
})
class QuietRogueApplication {}

/** A service that posts to a webhook as the application starts. */
@Injectable()
class RogueStartService implements OnStart {
  async onStart(): Promise<void> {
    await fetch(shadowWorld.rogueUrl, { method: "POST" });
  }
}

@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider, RogueStartService],
  version: "1.0.0",
  storage: sqliteTestStorage({
    only: [SqliteExecutionHistoryRepository],
    pii: { secret: "SHADOW_PII_SECRET" },
  }),
  workflows: [ShadowDeskWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class RogueStartApplication {}
