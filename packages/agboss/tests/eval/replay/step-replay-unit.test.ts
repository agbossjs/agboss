/**
 * #863, decision 142: the step through the replay session on its own — what is recorded (a plain outcome, whole, read back the
 * same), what never is (an error or a pause, approvals, undo entries, calls to peers, live tools, an outcome that does not survive JSON or the
 * strict shape), and what a hit hands on (no spend, `isReplayed`, the cost kept as telemetry).
 */
import { describe, expect, it } from "vitest";
import { GraphInterrupt } from "../../../src/langchain-adapter/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { CostSource } from "../../../src/finops/cost-source.js";
import { ToolCallStatus } from "../../../src/flow/runtime/tool-calls.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { usd } from "../../../src/units/index.js";
import { canonicalDigest } from "../../../src/trust/canonical.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import type { NodeOutcome } from "../../../src/flow/runtime/node-runner.js";
import type { StepReplayAt } from "../../../src/flow/runtime/step-replay.js";
import { ToolEvalMode } from "../../../src/eval/suite/node-case.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";
import { stepReplayHookOf, type StepReplayAsk } from "../../../src/eval/replay/step-replay.js";
import { stepPayloadOf, storedStepOf } from "../../../src/eval/replay/step-payload.js";
import { toolCallsOf } from "../../../src/testing/contracts/tool-calls-data.js";

const digest = (char: string): string => char.repeat(64);

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
}

let clock = 0;
const sessionOf = (store: ReplayStore, over: Partial<EvalReplay> = {}): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => new Date(Date.UTC(2026, 11, 5, 12, 0, 0, clock)),
  store,
  caseIdentityOf: () => digest("c"),
  manifestOfNode: () => undefined,
  manifestOfStep: () => replayManifestOf({ core: digest("a") }),
  manifestOfJudge: () => undefined,
  decisions: [],
  ...over,
});

const askOf = (replay: EvalReplay, over: Partial<StepReplayAsk> = {}): StepReplayAsk => ({
  replay,
  suite: "s",
  caseName: "c",
  run: 1,
  turn: 0,
  toolEvalMode: undefined,
  readOnlyTools: new Set<string>(),
  ...over,
});

const at = (over: Partial<StepReplayAt> = {}): StepReplayAt => ({
  node: "planner-agent",
  nodeId: "planner-agent",
  visitNumber: 1,
  copyNumber: 1,
  itemIndex: null,
  quorumGroup: null,
  stepInputDigest: digest("d"),
  ...over,
});

const call = (cost: number): UsageRecord => ({
  caller: "planner-agent",
  model: "m",
  provider: "p",
  costUsd: usd(cost),
  costSource: CostSource.Api,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

const outcomeOf = (over: Partial<NodeOutcome> = {}): NodeOutcome => ({
  value: { value: { outline: "intro" } },
  read: ["start:1"],
  usage: [call(0.25), call(0.125)],
  ...over,
});

describe("what a step keeps: stepPayloadOf", () => {
  const stepped = (outcome: NodeOutcome) => ({
    outcome,
    usd: 0.375,
    tokens: 30,
    latencyMs: 12,
    retries: 0,
  });

  it("an outcome without its spend, its approvals and its mark: the rest as JSON keeps it", () => {
    const payload = stepPayloadOf(
      stepped(
        outcomeOf({
          route: "a",
          launch: ["b", "c"],
          piiTokens: { "<name:abc123>": "Ann" },
          fileTranscripts: { f: "text" },
        }),
      ),
    );

    expect(payload).toStrictEqual({
      outcome: {
        value: { value: { outline: "intro" } },
        route: "a",
        launch: ["b", "c"],
        read: ["start:1"],
        piiTokens: { "<name:abc123>": "Ann" },
        fileTranscripts: { f: "text" },
      },
      usd: 0.375,
      tokens: 30,
      latencyMs: 12,
      retries: 0,
    });
  });

  it("a value that is no JSON (a bigint, a cycle) is no payload: nothing is written", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;

    expect(stepPayloadOf(stepped(outcomeOf({ value: { value: { n: 1n } } })))).toBeUndefined();
    expect(stepPayloadOf(stepped(outcomeOf({ value: { value: cycle } })))).toBeUndefined();
  });

  it("a part the strict shape does not know is no payload: the schema never drops what it is given", () => {
    const withExtra = { ...outcomeOf(), extra: 1 } as NodeOutcome;
    const toolCall = asFixture<NonNullable<NodeOutcome["toolCalls"]>[number]>({
      step: {},
      status: ToolCallStatus.Succeeded,
      input: {},
      isResultTruncated: false,
      startedAt: "a",
      endedAt: "b",
    });

    expect(stepPayloadOf(stepped(withExtra))).toBeUndefined();
    expect(stepPayloadOf(stepped(outcomeOf({ toolCalls: [toolCall] })))).toBeUndefined();
  });

  it.each([
    ["a NaN", Number.NaN],
    ["an Infinity", Number.POSITIVE_INFINITY],
    ["a Map", new Map([["a", 1]])],
    ["a Set", new Set([1])],
    ["a Date", new Date(0)],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["a hole in a list", [1, undefined]],
    ["an object that writes itself", { toJSON: () => 1 }],
  ])("%s in a value is what JSON would change without a word: no payload", (_name, value) => {
    expect(stepPayloadOf(stepped(outcomeOf({ value: { value: { v: value } } })))).toBeUndefined();
  });

  it("a finish's output and a value's variant and finish are kept; the spend, the approvals, the undo entries, the peers' calls and the mark of a replay are not", () => {
    const payload = stepPayloadOf(
      stepped(
        outcomeOf({
          finish: { output: { text: "done" } },
          value: { value: { v: 1 }, variant: "VariantDto", finish: "end" },
          approvals: [],
          compensations: [],
          a2aCalls: [],
          isReplayed: true,
        }),
      ),
    );

    expect(payload?.outcome).toStrictEqual({
      finish: { output: { text: "done" } },
      value: { value: { v: 1 }, variant: "VariantDto", finish: "end" },
      read: ["start:1"],
    });
  });

  it("a class whose prototype writes itself differently (toJSON) is no payload, nor is a record the shape would trim", () => {
    class Lossy {
      toJSON(): unknown {
        return { other: 1 };
      }
    }
    const verdict = asFixture<NonNullable<NodeOutcome["judgeVerdicts"]>[number]>({
      judge: { name: "j", kind: ComponentKind.Judge },
      attempt: 0,
      passed: true,
      extra: "a field the stored shape does not know",
    });

    expect(stepPayloadOf(stepped(outcomeOf({ value: { value: new Lossy() } })))).toBeUndefined();
    expect(stepPayloadOf(stepped(outcomeOf({ judgeVerdicts: [verdict] })))).toBeUndefined();
  });

  it("a DTO instance is its fields, a nested list and a null are themselves", () => {
    class Dto {
      readonly text = "t";
      readonly list = [1, "a", null, { n: 2 }];
    }

    const payload = stepPayloadOf(stepped(outcomeOf({ value: { value: new Dto() } })));

    expect(payload?.outcome.value?.value).toEqual({ text: "t", list: [1, "a", null, { n: 2 }] });
  });

  it("an `undefined` is absent, as JSON writes it", () => {
    const payload = stepPayloadOf(stepped(outcomeOf({ value: { value: { a: 1, b: undefined } } })));

    expect(payload?.outcome.value?.value).toEqual({ a: 1 });
  });
});

describe("what a hit is: storedStepOf", () => {
  it("is the outcome with no spend, marked replayed, and what the live step cost", () => {
    const payload = stepPayloadOf({
      outcome: outcomeOf(),
      usd: 0.375,
      tokens: 30,
      latencyMs: 12,
      retries: 2,
    });

    const hit = storedStepOf(payload);

    expect(hit).toMatchObject({ usd: 0.375, tokens: 30, latencyMs: 12, retries: 2 });
    expect(hit?.outcome).toStrictEqual({
      value: { value: { outline: "intro" } },
      read: ["start:1"],
      usage: [],
      isReplayed: true,
    });
  });

  it("is nothing for what this code did not write", () => {
    expect(storedStepOf(undefined)).toBeUndefined();
    expect(storedStepOf({ outcome: { read: [] } })).toBeUndefined();
    expect(
      storedStepOf({
        outcome: { read: [], usage: [] },
        usd: 0,
        tokens: 0,
        latencyMs: 0,
        retries: 0,
      }),
    ).toBeUndefined();
    expect(
      storedStepOf({
        outcome: { read: [], isReplayed: true },
        usd: 0,
        tokens: 0,
        latencyMs: 0,
        retries: 0,
      }),
    ).toBeUndefined();
    expect(
      storedStepOf({ outcome: { read: [] }, usd: -1, tokens: 0, latencyMs: 0, retries: 0 }),
    ).toBeUndefined();
  });

  it("keeps the records the outcome had, each only when it was there", () => {
    const payload = stepPayloadOf({
      outcome: outcomeOf({
        judgeVerdicts: [],
        guardrailDecisions: [],
        toolCalls: [],
        retrievals: [],
      }),
      usd: 0,
      tokens: 0,
      latencyMs: 0,
      retries: 0,
    });

    expect(storedStepOf(payload)?.outcome).toMatchObject({
      judgeVerdicts: [],
      guardrailDecisions: [],
      toolCalls: [],
      retrievals: [],
    });
    expect(
      Object.keys(
        storedStepOf(
          stepPayloadOf({ outcome: outcomeOf(), usd: 0, tokens: 0, latencyMs: 0, retries: 0 }),
        )?.outcome ?? {},
      ).sort(),
    ).toEqual(["isReplayed", "read", "usage", "value"]);
  });
});

describe("a step through the hook", () => {
  const liveOf = (outcome: NodeOutcome, ran: { count: number }) => () => {
    ran.count += 1;
    clock += 40;
    return Promise.resolve(outcome);
  };

  it("a step that reports no spend costs nothing", async () => {
    const store = new MemoryStore();
    await stepReplayHookOf(askOf(sessionOf(store))).run(at(), () =>
      Promise.resolve({ value: { value: 1 }, read: [] }),
    );
    const second = sessionOf(store);

    await stepReplayHookOf(askOf(second)).run(at(), () => Promise.reject(new Error("not asked")));

    expect(second.decisions[0]).toMatchObject({ savedUsd: 0, savedTokens: 0, savedRetries: 0 });
  });

  it("runs live and records the first time; the second time it is the entry, with no model run and no spend", async () => {
    const store = new MemoryStore();
    const ran = { count: 0 };
    clock = 0;
    const first = sessionOf(store);

    const live = await stepReplayHookOf(askOf(first)).run(at(), liveOf(outcomeOf(), ran));
    const second = sessionOf(store);
    const hit = await stepReplayHookOf(askOf(second)).run(at(), liveOf(outcomeOf(), ran));

    expect(live.isReplayed).toBeUndefined();
    expect(live.usage).toHaveLength(2);
    expect(hit.isReplayed).toBe(true);
    expect(hit.usage).toEqual([]);
    expect(hit.value).toEqual(live.value);
    expect(ran.count).toBe(1);
    expect(second.decisions).toEqual([
      {
        kind: "step",
        suite: "s",
        caseName: "c",
        run: 1,
        node: "planner-agent",
        visit: 1,
        copy: 1,
        outcome: "replayed",
        savedUsd: 0.375,
        savedTokens: 30,
        savedLatencyMs: 40,
        savedRetries: 0,
      },
    ]);
  });

  it("the decision of a step in an item names it; one in the main path does not", async () => {
    const store = new MemoryStore();
    const session = sessionOf(store);

    await stepReplayHookOf(askOf(session)).run(at({ itemIndex: 3, copyNumber: 2 }), () =>
      Promise.resolve(outcomeOf()),
    );

    expect(session.decisions[0]).toMatchObject({ item: 3, copy: 2, visit: 1 });
    expect(Object.keys(session.decisions[0] ?? {})).toContain("item");
    const plain = sessionOf(store);
    await stepReplayHookOf(askOf(plain)).run(at(), () => Promise.resolve(outcomeOf()));
    expect(Object.keys(plain.decisions[0] ?? {})).not.toContain("item");
  });

  it("the retries of a step are the most replies its judges turned down before one stood", async () => {
    const store = new MemoryStore();
    const verdict = (attempt: number) => ({
      judge: { name: "j", kind: ComponentKind.Judge },
      attempt,
      passed: attempt === 2,
    });
    const outcome = outcomeOf({
      judgeVerdicts: asFixture<NodeOutcome["judgeVerdicts"]>([verdict(0), verdict(1), verdict(2)]),
    });
    const session = sessionOf(store);
    await stepReplayHookOf(askOf(session)).run(at(), () => Promise.resolve(outcome));
    const second = sessionOf(store);

    await stepReplayHookOf(askOf(second)).run(at(), () => Promise.reject(new Error("not asked")));

    expect(second.decisions[0]?.savedRetries).toBe(2);
  });

  it("a step that threw is no entry: its error is thrown as it is, and its decision says it was not recorded", async () => {
    const store = new MemoryStore();
    const session = sessionOf(store);
    const pause = new GraphInterrupt([{ value: "pause" }]);

    await expect(
      stepReplayHookOf(askOf(session)).run(at(), () => Promise.reject(pause)),
    ).rejects.toBe(pause);
    await expect(
      stepReplayHookOf(askOf(session)).run(at({ node: "b" }), () =>
        Promise.reject(new Error("boom")),
      ),
    ).rejects.toThrow("boom");

    expect(store.files.size).toBe(0);
    expect(session.decisions.map((one) => [one.node, one.outcome, one.reason])).toEqual([
      ["planner-agent", "live", "not-recorded"],
      ["b", "live", "not-recorded"],
    ]);
  });

  it.each([
    ["approvals", { approvals: asFixture<NodeOutcome["approvals"]>([{ id: "a" }]) }],
    ["undo entries", { compensations: asFixture<NodeOutcome["compensations"]>([{ id: "u" }]) }],
    [
      "a call to a peer (#1609)",
      { a2aCalls: asFixture<NodeOutcome["a2aCalls"]>([{ agent: "p" }]) },
    ],
    ["an outcome the strict shape refuses", { value: { value: { n: 1n } } }],
  ])("a step with %s is run live and never kept", async (_name, over) => {
    const store = new MemoryStore();
    const session = sessionOf(store);

    const result = await stepReplayHookOf(askOf(session)).run(at(), () =>
      Promise.resolve(outcomeOf(over)),
    );

    expect(result.isReplayed).toBeUndefined();
    expect(store.files.size).toBe(0);
    expect(session.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("a step is kept only when every tool that ran in it is declared read-only", async () => {
    const call = (tool: string) =>
      asFixture<NonNullable<NodeOutcome["toolCalls"]>[number]>({
        step: {
          component: { name: tool, kind: ComponentKind.Tool },
          nodeId: "planner-agent",
          visitNumber: 1,
          idempotencyKey: "k",
          copyNumber: 1,
          validationAttempts: 0,
        },
        input: {},
        output: {},
        status: ToolCallStatus.Succeeded,
        isResultTruncated: false,
        startedAt: "2026-12-05T12:00:00.000Z",
        endedAt: "2026-12-05T12:00:01.000Z",
      });
    const kept = async (tools: string[], readOnly: string[]) => {
      const store = new MemoryStore();
      await stepReplayHookOf(askOf(sessionOf(store), { readOnlyTools: new Set(readOnly) })).run(
        at(),
        () => Promise.resolve(outcomeOf({ toolCalls: tools.map(call) })),
      );
      return store.files.size > 0;
    };

    expect(await kept(["get-order-tool"], ["get-order-tool"])).toBe(true);
    expect(await kept([], [])).toBe(true);
    expect(await kept(["get-order-tool", "refund-tool"], ["get-order-tool"])).toBe(false);
    expect(await kept(["refund-tool"], [])).toBe(false);
  });

  /** The step's one tool call, of a read-only tool, that ended with `status` (#1923). */
  const withCallOf = (status: ToolCallStatus) => {
    const toolCalls = toolCallsOf("the desk is closed").filter((call) => call.status === status);
    const tools = toolCalls.map((call) => call.step.component.name);
    return { outcome: outcomeOf({ toolCalls }), readOnlyTools: new Set(tools) };
  };

  it("#1923: a step whose read-only tool gave `null` is kept: `null` is an output", async () => {
    const store = new MemoryStore();
    const { outcome, readOnlyTools } = withCallOf(ToolCallStatus.Succeeded);
    const run = (live: () => Promise<NodeOutcome>) =>
      stepReplayHookOf(askOf(sessionOf(store), { readOnlyTools })).run(at(), live);

    await run(() => Promise.resolve(outcome));
    const hit = await run(() => Promise.reject(new Error("not asked")));

    expect(outcome.toolCalls).toHaveLength(1);
    expect(hit.toolCalls).toEqual(outcome.toolCalls);
  });

  describe.each([
    ["failed", ToolCallStatus.Failed],
    ["timed out", ToolCallStatus.TimedOut],
    ["was refused", ToolCallStatus.Refused],
    ["was declined", ToolCallStatus.Declined],
    ["was blocked", ToolCallStatus.Blocked],
    ["had invalid arguments", ToolCallStatus.InvalidArguments],
  ])("#1923: a step whose read-only tool call %s", (_name, status) => {
    const { outcome, readOnlyTools } = withCallOf(status);

    it("runs live each time and is never kept", async () => {
      const store = new MemoryStore();
      const session = sessionOf(store);
      const ran = { count: 0 };
      const hook = stepReplayHookOf(askOf(session, { readOnlyTools }));

      await hook.run(at(), liveOf(outcome, ran));
      await hook.run(at(), liveOf(outcome, ran));

      expect(outcome.toolCalls).toHaveLength(1);
      expect(ran.count).toBe(2);
      expect(store.files.size).toBe(0);
      expect(session.decisions.map((one) => [one.outcome, one.reason])).toEqual([
        ["live", "not-recorded"],
        ["live", "not-recorded"],
      ]);
    });

    it("is not read from an entry that holds it already", () => {
      const written = stepPayloadOf({ outcome, usd: 0, tokens: 0, latencyMs: 0, retries: 0 });

      expect(written?.outcome.toolCalls).toHaveLength(1);
      expect(storedStepOf(JSON.parse(JSON.stringify(written)))).toBeUndefined();
    });
  });

  it("a suite that calls its tools live keeps no step; every other mode does", async () => {
    for (const mode of [
      ToolEvalMode.Live,
      ToolEvalMode.Mock,
      ToolEvalMode.Cassette,
      ToolEvalMode.Sandbox,
      undefined,
    ]) {
      const store = new MemoryStore();
      await stepReplayHookOf(askOf(sessionOf(store), { toolEvalMode: mode })).run(at(), () =>
        Promise.resolve(outcomeOf()),
      );

      expect(store.files.size > 0, String(mode)).toBe(mode !== ToolEvalMode.Live);
    }
  });

  it("a step that read what the canonical form cannot say has no key: it is live and says unpinned", async () => {
    const store = new MemoryStore();
    const session = sessionOf(store);

    await stepReplayHookOf(askOf(session)).run(at({ stepInputDigest: null }), () =>
      Promise.resolve(outcomeOf()),
    );

    expect(store.files.size).toBe(0);
    expect(session.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
  });

  it("a step that took an answer from the attempt's queue is never recorded", async () => {
    const store = new MemoryStore();
    const session = sessionOf(store);
    let answered = 0;
    const attempt = { refusal: () => undefined, answered: () => answered };

    await stepReplayHookOf(askOf(session, { attempt })).run(at(), () => {
      answered += 1;
      return Promise.resolve(outcomeOf());
    });

    expect(store.files.size).toBe(0);
    expect(session.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("the key is made of the place, the run, the variant, the turn and what the step read: each is another entry", async () => {
    const store = new MemoryStore();
    const variants: [Partial<StepReplayAsk>, Partial<StepReplayAt>][] = [
      [{}, {}],
      [{ run: 2 }, {}],
      [{ variantIndex: 0 }, {}],
      [{ turn: 1 }, {}],
      [{ caseName: "d" }, {}],
      [{ suite: "t" }, {}],
      [{}, { visitNumber: 2 }],
      [{}, { copyNumber: 2 }],
      [{}, { itemIndex: 0 }],
      [{}, { quorumGroup: "quorum" }],
      [{}, { node: "other-agent" }],
      [{}, { stepInputDigest: digest("e") }],
    ];

    for (const [ask, place] of variants)
      await stepReplayHookOf(askOf(sessionOf(store), ask)).run(at(place), () =>
        Promise.resolve(outcomeOf()),
      );

    const files = [...store.files.keys()].filter((name) => name.startsWith("replay-step-"));
    expect(new Set(files).size).toBe(variants.length);
    const entry = store.files.get(files[0] ?? "") as ReplayEntry;
    expect(entry.keyParts.stepInputDigest).toBe(canonicalDigest({ read: digest("d"), turn: 0 }));
  });
});
