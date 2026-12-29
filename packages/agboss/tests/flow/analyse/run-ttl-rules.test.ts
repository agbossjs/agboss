/**
 * #1661 AC2: `@Workflow({ runTtl })` (or `@Application({ retention: { runTtl } })`) is required of a workflow with no
 * `@Memory` (`[limits.run-ttl-required]`); a value that is none of a duration above 0, `Ttl.Forever` and `Ttl.None`
 * is `[limits.run-ttl-invalid]`; `Ttl.None` beside a `@Memory` is `[limits.run-ttl-conflicts-with-memory]`; and a run
 * row nothing ever removes is the warning `[retention.unbounded-storage]`.
 */
import { describe, expect, it } from "vitest";
import {
  Agent,
  Application,
  KeptHistory,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  type KeptHistorySetting,
} from "../../../src/index.js";
import type { Class } from "../../../src/components/injection.js";
import { applicationOf } from "../../../src/application/assemble.js";
import { assemblyWarningsOf } from "../../../src/application/start-log.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { days, hours, megabytes, type Milliseconds } from "../../../src/units/index.js";
import { TurnLimit } from "../../../src/config/types.js";
import {
  effectiveRunTtlOf,
  isStateful,
  runTtlProblem,
  runTtlViolations,
  unboundedStorageWarnings,
} from "../../../src/application/run-ttl.js";
import type { AssembledWorkflow } from "../../../src/workflow.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { onStart } from "../../helpers/flow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

let count = 0;

/** A memory of its own `ttl`, and the rest of what a test sets on it. */
const memoryOf = (options: {
  readonly ttl: Milliseconds | Ttl.Forever;
  readonly keptHistory?: KeptHistorySetting;
  readonly uncompactedTurns?: number;
  readonly turnsBetweenCompactions?: number;
}): Class => {
  count += 1;
  @Memory({
    name: `run-ttl-${String(count)}-memory`,
    description: "A memory",
    uncompactedTurns: 2,
    keptHistory: { maxTurns: 50 },
    ...options,
  })
  class RunTtlMemory {}
  return RunTtlMemory;
};

interface WorkflowSpec {
  readonly runTtl?: unknown;
  readonly memory?: Class;
  /** A memory of the workflow's agent only: the workflow itself declares none. */
  readonly agentMemory?: Class;
}

/** A workflow of one agent, with the `runTtl` and the memory a test gives it (a JavaScript caller may give anything). */
const workflowOf = (spec: WorkflowSpec): Class => {
  count += 1;
  const name = `run-ttl-${String(count)}`;
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "A message",
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: "The answer",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  @Agent({
    name: `${name}-agent`,
    description: "Answers",
    prompt: inline("Answer."),
    model: "test/chat",
    ...(spec.agentMemory === undefined ? {} : { memory: spec.agentMemory }),
  })
  class Replier {}
  @Workflow({
    defaults: { models: { maxTokens: 1000 } },
    name: `${name}-workflow`,
    version: "1.0.0",
    historyTtl: Ttl.Forever,
    flow: [onStart(Start).toAgent(Replier).toFinish(Finish)],
    ...("runTtl" in spec ? { runTtl: spec.runTtl as never } : {}),
    ...(spec.memory === undefined ? {} : { memory: spec.memory }),
  })
  class Named {}
  return Named;
};

const applicationWith = (workflows: readonly Class[], retention?: object): Class => {
  count += 1;
  @Application({
    name: `run-ttl-${String(count)}-application`,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows,
    budgets: TEST_BUDGETS,
    ...(retention === undefined ? {} : { retention: retention }),
  })
  class RunTtlApplication {}
  return RunTtlApplication;
};

/** The violations assembly refuses the application with, by code and message. */
async function refusalOf(application: Class): Promise<{ code: string; message: string }[]> {
  try {
    await applicationOf(application);
  } catch (error) {
    const { violations } = error as { violations?: readonly { code: string; message: string }[] };
    if (violations === undefined) throw error;
    return violations.map(({ code, message }) => ({ code, message }));
  }
  return [];
}

const warningsOf = async (application: Class) =>
  assemblyWarningsOf(await applicationOf(application))
    .filter(({ code }) => code === "retention.unbounded-storage")
    .map(({ message }) => message);

describe("#1661 AC2: [limits.run-ttl-required]", () => {
  it("AC2: a workflow with no @Memory and no runTtl, under an application with none, is refused, naming the workflow", async () => {
    const workflow = workflowOf({});

    const [found, ...rest] = await refusalOf(applicationWith([workflow]));

    expect(rest).toEqual([]);
    expect(found?.code).toBe("limits.run-ttl-required");
    expect(found?.message).toMatch(/^run-ttl-\d+-workflow has no @Memory and sets no runTtl/);
  });

  it("AC2: an explicit runTtl is no refusal: a duration, Ttl.None and Ttl.Forever alike", async () => {
    for (const runTtl of [hours(1), days(7), Ttl.None, Ttl.Forever])
      expect(await refusalOf(applicationWith([workflowOf({ runTtl })]))).toEqual([]);
  });

  it("AC2: the application's retention.runTtl covers a workflow that sets none", async () => {
    for (const runTtl of [days(1), Ttl.None, Ttl.Forever])
      expect(await refusalOf(applicationWith([workflowOf({})], { runTtl }))).toEqual([]);
  });

  it("AC2: retention.idleThreadTtl, the older name of the duration, answers where runTtl is not set", async () => {
    expect(await refusalOf(applicationWith([workflowOf({})], { idleThreadTtl: hours(2) }))).toEqual(
      [],
    );
  });

  it("AC2: a workflow with a @Memory needs no runTtl: its own ttl is the choice", async () => {
    const workflow = workflowOf({ memory: memoryOf({ ttl: hours(1) }) });

    expect(await refusalOf(applicationWith([workflow]))).toEqual([]);
  });

  it("AC2: an option left out is the same as one set to undefined", async () => {
    const [found] = await refusalOf(applicationWith([workflowOf({ runTtl: undefined })]));

    expect(found?.code).toBe("limits.run-ttl-required");
  });
});

describe("#1661 AC2: [limits.run-ttl-invalid]", () => {
  it.each([
    ["0", 0, "0"],
    ["a negative number", -1, "-1"],
    ["NaN", Number.NaN, "NaN"],
    ["Infinity", Number.POSITIVE_INFINITY, "Infinity"],
    ["a word", "soon", "a string"],
    ["null", null, "null"],
    ["an object", {}, "an object"],
  ])("AC2: %s is refused, named by its kind and never its text", async (_kind, value, shown) => {
    const [found, ...rest] = await refusalOf(applicationWith([workflowOf({ runTtl: value })]));

    expect(rest).toEqual([]);
    expect(found?.code).toBe("limits.run-ttl-invalid");
    expect(found?.message).toMatch(
      new RegExp(`^run-ttl-\\d+-workflow has runTtl: ${shown}, not a duration above 0`),
    );
    expect(found?.message).not.toContain("soon");
  });
});

describe("#1661 AC2: [limits.run-ttl-conflicts-with-memory]", () => {
  it("AC2: Ttl.None on a workflow with a @Memory is refused: the memory keeps its thread, the TTL keeps no run", async () => {
    const workflow = workflowOf({ runTtl: Ttl.None, memory: memoryOf({ ttl: hours(1) }) });

    const [found, ...rest] = await refusalOf(applicationWith([workflow]));

    expect(rest).toEqual([]);
    expect(found?.code).toBe("limits.run-ttl-conflicts-with-memory");
    expect(found?.message).toMatch(/^run-ttl-\d+-workflow has a @Memory/);
  });

  it("C2: the application's Ttl.None is refused for a workflow whose memory is on its agent only", async () => {
    const workflow = workflowOf({ agentMemory: memoryOf({ ttl: hours(1) }) });

    const [found, ...rest] = await refusalOf(applicationWith([workflow], { runTtl: Ttl.None }));

    expect(rest).toEqual([]);
    expect(found?.code).toBe("limits.run-ttl-conflicts-with-memory");
    expect(found?.message).toMatch(/^run-ttl-\d+-workflow has a @Memory/);
    expect(found?.message).toContain("retention.runTtl");
  });

  it("C2: the application's Ttl.None stays fine for a stateless workflow beside the stateful one", async () => {
    const stateless = workflowOf({});

    expect(await refusalOf(applicationWith([stateless], { runTtl: Ttl.None }))).toEqual([]);
  });

  it("AC2: a duration beside a @Memory is no conflict: the memory's ttl wins", async () => {
    const workflow = workflowOf({ runTtl: days(1), memory: memoryOf({ ttl: hours(1) }) });

    expect(await refusalOf(applicationWith([workflow]))).toEqual([]);
  });
});

describe("#1661 AC2: [retention.unbounded-storage]", () => {
  it("AC2: runTtl: Ttl.Forever with no @Memory warns, naming the workflow and the fix", async () => {
    const [text, ...rest] = await warningsOf(
      applicationWith([workflowOf({ runTtl: Ttl.Forever })]),
    );

    expect(rest).toEqual([]);
    expect(text).toMatch(/^run-ttl-\d+-workflow has runTtl: Ttl.Forever and no @Memory/);
    expect(text).toContain("days(7)");
  });

  it("AC2: the application's retention.runTtl: Ttl.Forever warns for the workflow that falls back on it", async () => {
    const warnings = await warningsOf(applicationWith([workflowOf({})], { runTtl: Ttl.Forever }));

    expect(warnings).toHaveLength(1);
  });

  it("AC2: a finite runTtl, Ttl.None and a finite memory warn of nothing", async () => {
    const workflows = [
      workflowOf({ runTtl: days(7) }),
      workflowOf({ runTtl: Ttl.None }),
      workflowOf({ memory: memoryOf({ ttl: hours(1) }) }),
    ];

    expect(await warningsOf(applicationWith(workflows))).toEqual([]);
  });

  it("AC2: a memory that keeps its threads for ever AND every turn warns; bounding the turns does not", async () => {
    const unbounded = memoryOf({ ttl: Ttl.Forever, keptHistory: KeptHistory.Unlimited });
    const bounded = memoryOf({ ttl: Ttl.Forever, keptHistory: { maxTurns: 50 } });
    const bySize = memoryOf({ ttl: Ttl.Forever, keptHistory: { maxSize: megabytes(8) } });

    const warned = await warningsOf(applicationWith([workflowOf({ memory: unbounded })]));
    const quiet = await warningsOf(
      applicationWith([workflowOf({ memory: bounded }), workflowOf({ memory: bySize })]),
    );

    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("keptHistory: KeptHistory.Unlimited");
    expect(quiet).toEqual([]);
  });
});

describe("#1661: @Memory({ keptHistory })", () => {
  const refusedOf = async (memory: Class) => refusalOf(applicationWith([workflowOf({ memory })]));
  const limited = (keptHistory: unknown, rest: object = {}) =>
    memoryOf({ ttl: hours(1), ...rest, keptHistory: keptHistory as KeptHistorySetting });

  it("left out it is memory.kept-history-required, and the message shows both fixes", async () => {
    const [refused, ...others] = await refusedOf(limited(undefined));

    expect(others).toEqual([]);
    expect(refused?.code).toBe("memory.kept-history-required");
    expect(refused?.message).toContain("keptHistory: { maxSize: megabytes(8), maxTurns: 1000 }");
    expect(refused?.message).toContain("KeptHistory.Unlimited");
  });

  it.each([
    ["no turn", { maxTurns: 0 }],
    ["a fraction of a turn", { maxTurns: 2.5 }],
    ["fewer turns than the window", { maxTurns: 1 }],
    ["no size", { maxSize: 0 }],
    ["a size that is no number", { maxSize: "8 MB" }],
    ["an endless size", { maxSize: Number.POSITIVE_INFINITY }],
    ["a good size beside a bad number", { maxSize: megabytes(1), maxTurns: -1 }],
    ["neither", {}],
    ["an option it does not have", { maxTurns: 10, maxTurn: 10 }],
    ["a number", 50],
    ["null", null],
    ["Ttl.Forever", Ttl.Forever],
  ])("%s is memory.invalid-setting", async (_kind, keptHistory) => {
    const codes = (await refusedOf(limited(keptHistory))).map(({ code }) => code);

    expect(codes).toEqual(["memory.invalid-setting"]);
  });

  it("a size, a number that holds the window, both and KeptHistory.Unlimited pass", async () => {
    const good: readonly KeptHistorySetting[] = [
      { maxTurns: 2 },
      { maxSize: megabytes(8) },
      { maxSize: megabytes(8), maxTurns: 1000 },
      KeptHistory.Unlimited,
    ];
    for (const keptHistory of good) expect(await refusedOf(limited(keptHistory))).toEqual([]);
  });

  it("the window left out is its default of 5; one of every turn asks for no number", async () => {
    const byDefault = { uncompactedTurns: undefined };
    expect(await refusedOf(limited({ maxTurns: 4 }, byDefault))).toHaveLength(1);
    expect(await refusedOf(limited({ maxTurns: 5 }, byDefault))).toEqual([]);
    const all = { uncompactedTurns: TurnLimit.All };
    expect(await refusedOf(limited({ maxTurns: 1 }, all))).toEqual([]);
  });
});

/** An assembled workflow as the rules read it: its name, its class and the memories it was given (none: the key is absent). */
const assembled = (
  name: string,
  spec: WorkflowSpec,
  memories?: {
    readonly memories: readonly object[];
    readonly keeping?: readonly object[];
    readonly threadTtl?: Ttl.Forever | Milliseconds;
  },
): AssembledWorkflow =>
  asFixture<AssembledWorkflow>({
    config: { name },
    graph: { type: workflowOf(spec) },
    ...(memories === undefined ? {} : { memories }),
  });

const memoryEntry = (
  type: Class,
  ttl: Ttl.Forever | Milliseconds,
  keptHistory: KeptHistorySetting,
) => ({
  name: "a-memory",
  type,
  ttl,
  keptHistory,
});

describe("#1661 AC2: the rules on a workflow as assembled", () => {
  it("AC2: a workflow with no memories at all is stateless, and falls back on the application", () => {
    const bare = assembled("bare", { runTtl: undefined });

    expect(isStateful(bare)).toBe(false);
    expect(isStateful(assembled("with", {}, { memories: [{}] }))).toBe(true);
    expect(effectiveRunTtlOf(bare, { runTtl: days(2) })).toBe(days(2));
    expect(effectiveRunTtlOf(bare, {})).toBeUndefined();
    expect(
      effectiveRunTtlOf(assembled("with", {}, { memories: [{}], threadTtl: hours(1) }), {}),
    ).toBe(hours(1));
  });

  it.each(["7", true, [], "Infinity"])(
    "AC2: %j is no run TTL, whatever it would compare to",
    (value) => {
      expect(runTtlProblem(value)).toMatch(/^runTtl: .*, not a duration above 0/);
    },
  );

  it("AC2: each refusal names the workflow as its node, and shows the fix", () => {
    const violations = runTtlViolations(
      [
        assembled("invalid-workflow", { runTtl: "soon" }),
        assembled("conflict-workflow", { runTtl: Ttl.None }, { memories: [{}] }),
        assembled("required-workflow", {}),
      ],
      {},
    );

    expect(violations.map(({ code, nodes }) => ({ code, nodes }))).toEqual([
      { code: "limits.run-ttl-invalid", nodes: ["invalid-workflow"] },
      { code: "limits.run-ttl-conflicts-with-memory", nodes: ["conflict-workflow"] },
      { code: "limits.run-ttl-required", nodes: ["required-workflow"] },
    ]);
    expect(violations[0]?.message).toContain(
      "@Workflow({ runTtl: days(7) }) keeps a finished run for 7 days",
    );
    expect(violations[2]?.message).toContain(
      "@Workflow({ runTtl: days(7) }) keeps a finished run for 7 days",
    );

    const bothNone = runTtlViolations(
      [assembled("own-none-workflow", { runTtl: Ttl.None }, { memories: [{}] })],
      { runTtl: Ttl.None },
    );
    expect(bothNone[0]?.message).toContain("and runTtl: Ttl.None, which keeps no run");
    expect(bothNone[0]?.message).not.toContain("inherits retention.runTtl");
  });

  it("AC2: a workflow with no memories and Ttl.Forever from the application warns; with a finite one it does not", () => {
    const bare = assembled("bare-workflow", {});

    expect(unboundedStorageWarnings([bare], { runTtl: Ttl.Forever })).toHaveLength(1);
    expect(unboundedStorageWarnings([bare], { runTtl: days(1) })).toEqual([]);
  });

  it("AC2: only a memory that keeps its threads for ever and every turn is unbounded", () => {
    const memory = memoryOf({ ttl: Ttl.Forever });
    const warn = (...entries: readonly ReturnType<typeof memoryEntry>[]) =>
      unboundedStorageWarnings([assembled("w", {}, { memories: [], keeping: entries })], {}).length;

    expect(warn(memoryEntry(memory, hours(1), KeptHistory.Unlimited))).toBe(0); // a finite ttl is bounded
    expect(warn(memoryEntry(memory, Ttl.Forever, { maxTurns: 50 }))).toBe(0);
    expect(warn(memoryEntry(memory, Ttl.Forever, KeptHistory.Unlimited))).toBe(1);
  });
});
