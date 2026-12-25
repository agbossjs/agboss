/**
 * #884 (decisions 101.6 and 109.2) — a suite of a workflow never runs its actions, tools, MCP servers and A2A agents
 * for real unless it says so: by default no request but a model provider's leaves an attempt, and one that was refused
 * fails the run even when the component swallowed the failure. `toolCassette`, `given` and `sandbox` answer instead.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { McpConnect } from "../../src/app/app-deps.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { Class } from "../../src/components/injection.js";
import {
  EvalRunMode,
  EvalSuite,
  ToolEvalMode,
  evalCase,
  mustClarify,
  runEvalSuite,
  sameDecision,
  toolCall,
  variant,
  type EvalAttempt,
  type EvalCase,
  type EvalGiven,
  type EvalRunReport,
} from "../../src/eval/index.js";
import { builtForEvalOf } from "../../src/eval/run/attempt-isolation.js";
import { runSuiteOn, type EvalRunOptions } from "../../src/eval/run/run-suite.js";
import { isEffectful } from "../../src/eval/suite/live-effects.js";
import { evalSuiteOf } from "../../src/eval/suite/eval-suite.decorator.js";
import { evalSuiteViolations } from "../../src/eval/suite/suite-rules.js";
import {
  ApprovalStart,
  BoundaryApplication,
  ChargeAction,
  ChargeStart,
  DeskStart,
  FakeBilling,
  LiveBilling,
  LocalStart,
  LookupTool,
  NoteStart,
  NotesServer,
  QuoteStart,
  QuotesAgent,
  ReaderStart,
  RogueStart,
  WriterStart,
  world,
} from "./fixtures/boundary-desk.fixture.js";
import { countingHttp, type Counted } from "./shadow/world.js";

const processEnv = {
  BOUNDARY_PII_SECRET: "eval-boundaries-test-pii-secret-0123456789",
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "eval-boundaries-test-idempotency-secret-0123456789",
};

let dir = "";
let outside: Counted;
let model: Counted;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agboss-eval-boundaries-"));
  outside = await countingHttp();
  model = await countingHttp();
  world.url = outside.url;
  world.modelUrl = model.url;
});

afterAll(async () => {
  await outside.close();
  await model.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  world.local = 0;
  world.wrote = 0;
  world.tools = 0;
  world.fakes = [];
});

interface SuiteExtras {
  readonly toolEvalMode?: ToolEvalMode;
  readonly toolCassette?: string;
  readonly sandbox?: readonly Class[];
  readonly runs?: number;
  readonly beforeAttempt?: (attempt: EvalAttempt) => void;
}

const caseOf = (extras: Partial<EvalCase> = {}): EvalCase =>
  evalCase({ name: "one", input: { text: "7" }, ...extras });

/** A suite of one start with the options under test. */
function suiteOf(start: Class, extras: SuiteExtras = {}, ...cases: readonly EvalCase[]): Class {
  @EvalSuite({
    name: "boundary-eval-suite",
    start,
    ...extras,
    cases: (cases.length === 0 ? [caseOf()] : cases) as never,
  })
  class BoundaryEvalSuite {}
  return BoundaryEvalSuite;
}

const cassette = (name: string, calls: readonly object[]): string => {
  const file = `${name}.tool-cassette.json`;
  writeFileSync(
    join(dir, file),
    JSON.stringify({ kind: "agboss.tool-cassette", schemaVersion: 1, calls }),
  );
  return file;
};

const run = (suite: Class, mode = EvalRunMode.FastGate): Promise<EvalRunReport> =>
  runEvalSuite(BoundaryApplication, suite, { suiteDir: dir, processEnv, mode });

const first = (report: EvalRunReport) => report.cases[0]?.runResults[0];
const codeOf = (report: EvalRunReport) => first(report)?.error?.code;
const answerOf = (report: EvalRunReport): string => JSON.stringify(first(report)?.trace ?? {});
const codes = (suite: Class): readonly string[] => {
  const meta = evalSuiteOf(suite);
  if (meta === undefined) throw new Error("not a suite");
  return evalSuiteViolations(BoundaryApplication, suite, meta).map(({ code }) => code);
};

describe("#884: the default of a suite of a workflow is ToolEvalMode.Sandbox", () => {
  it("an action's real service never reaches the network, attempt after attempt", async () => {
    const before = outside.hits();
    const report = await run(suiteOf(ChargeStart, { runs: 2 }));

    expect(outside.hits()).toBe(before);
    expect(first(report)?.passed).toBe(false);
    expect(first(report)?.error).toMatchObject({ code: "eval.network-blocked" });
    expect(first(report)?.error?.message).toContain("network fetch is not reached");
  });

  it("a component that swallows the refusal still fails its run", async () => {
    const before = outside.hits();
    const report = await run(suiteOf(RogueStart));

    expect(outside.hits()).toBe(before);
    expect(first(report)?.finish).toBe("boundary-workflow-finish");
    expect(first(report)?.passed).toBe(false);
    expect(codeOf(report)).toBe("eval.network-blocked");
  });

  it("a model provider's own requests pass, and the real tool runs", async () => {
    const before = model.hits();
    const report = await run(suiteOf(DeskStart));

    expect(first(report)?.error).toBeUndefined();
    expect(first(report)?.passed).toBe(true);
    expect(model.hits()).toBe(before + 2);
    expect(world.tools).toBe(1);
  });

  it("no MCP server is connected and none is called; no A2A agent is", async () => {
    const notes = await run(suiteOf(NoteStart));
    const quotes = await run(suiteOf(QuoteStart));

    expect(first(notes)?.error).toMatchObject({ code: "eval.network-blocked" });
    expect(first(notes)?.error?.message).toContain("mcp boundary-notes__read_note");
    expect(codeOf(quotes)).toBe("eval.network-blocked");
  });

  it("an action that reaches nothing runs for real", async () => {
    const report = await run(suiteOf(LocalStart));

    expect(first(report)?.passed).toBe(true);
    expect(world.local).toBe(1);
  });

  it("the sandbox services stand in place of the real ones", async () => {
    const before = outside.hits();
    const report = await run(suiteOf(ChargeStart, { sandbox: [FakeBilling], runs: 2 }));

    expect(first(report)?.passed).toBe(true);
    expect(report.cases[0]?.passed).toBe(2);
    expect(world.fakes).toEqual(["7", "7"]);
    expect(outside.hits()).toBe(before);
  });

  it("the case's seed reaches the hooks of its runs and of its variants", async () => {
    const seeds: unknown[] = [];
    const suite = suiteOf(
      LocalStart,
      {
        beforeAttempt: (attempt) => {
          seeds.push([attempt.attemptId, attempt.seed]);
        },
      },
      caseOf({
        given: { seed: { orders: ["7"] } },
        variants: [variant({ text: "8" }, sameDecision())],
      }),
    );
    await runEvalSuite(BoundaryApplication, suite, { metamorphic: true, processEnv });

    expect(seeds).toEqual([
      ["boundary-eval-suite/one/1", { orders: ["7"] }],
      ["boundary-eval-suite/one/1/v1", { orders: ["7"] }],
    ]);
  });

  it("a refused call of a variant fails the variant", async () => {
    const suite = suiteOf(
      RogueStart,
      {},
      caseOf({ variants: [variant({ text: "8" }, sameDecision())] }),
    );
    const report = await runEvalSuite(BoundaryApplication, suite, {
      metamorphic: true,
      processEnv,
    });

    expect(JSON.stringify(first(report)?.checks)).toContain("variant 1: eval.network-blocked");
  });
});

describe("#884: ToolEvalMode.Cassette is the default of a suite that names a toolCassette", () => {
  it("answers an outbound action, a tool, an MCP server and an A2A agent, and calls none of them", async () => {
    const before = outside.hits();
    const file = cassette("all", [
      {
        boundary: "action",
        name: "boundary-charge-action",
        input: { message: { text: "7" } },
        output: { text: "kept charge" },
      },
      {
        boundary: "tool",
        name: "boundary-lookup-tool",
        input: { text: "7" },
        output: { text: "kept lookup" },
      },
      {
        boundary: "mcp",
        name: "boundary-notes__read_note",
        input: { text: "7" },
        output: { text: "kept note" },
      },
      {
        boundary: "a2a",
        name: "boundary-quotes-a2a-agent.execute",
        input: { text: "7" },
        output: { text: "kept quote" },
      },
    ]);
    const reports = [
      await run(suiteOf(ChargeStart, { toolCassette: file, runs: 2 })),
      await run(suiteOf(DeskStart, { toolCassette: file })),
      await run(suiteOf(NoteStart, { toolCassette: file })),
      await run(suiteOf(QuoteStart, { toolCassette: file })),
    ];

    expect(reports.map((report) => first(report)?.error)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(reports.map(({ summary }) => summary.passHatK)).toEqual([1, 1, 1, 1]);
    expect(reports.map(answerOf)[1]).toContain("kept lookup");
    expect(world.tools).toBe(0);
    expect(outside.hits()).toBe(before);
  });

  it("answers a knowledge base's search, and a channel with what was recorded of it", async () => {
    const before = outside.hits();
    const file = cassette("people", [
      {
        boundary: "rag",
        name: "boundary-handbook-rag",
        output: { results: [{ text: "the kept handbook", source: "handbook.md" }] },
      },
      {
        boundary: "channel",
        name: "boundary-approval-channel.send",
        output: { kind: "decided", decision: { text: "kept approval" } },
      },
    ]);
    const reader = await run(suiteOf(ReaderStart, { toolCassette: file }));
    const approval = await run(suiteOf(ApprovalStart, { toolCassette: file }));

    expect(first(reader)?.error).toBeUndefined();
    expect(answerOf(reader)).toContain("the kept handbook");
    expect(first(approval)).toMatchObject({ passed: true, finish: "boundary-workflow-finish" });
    expect(outside.hits()).toBe(before);
  });

  it("a channel nothing was recorded of delivers nothing: the run waits for the case's answer", async () => {
    const before = outside.hits();
    const suite = suiteOf(
      ApprovalStart,
      { toolCassette: cassette("silent", []) },
      caseOf({ expectedStatus: ExecutionStatus.Paused }),
    );

    expect(first(await run(suite))).toMatchObject({ passed: true });
    expect(outside.hits()).toBe(before);
  });

  it("a call the cassette has no answer for fails the run", async () => {
    const file = cassette("other", [
      {
        boundary: "action",
        name: "boundary-charge-action",
        input: { message: { text: "8" } },
        output: { text: "kept" },
      },
    ]);
    const report = await run(suiteOf(ChargeStart, { toolCassette: file }));

    expect(first(report)?.error).toMatchObject({ code: "eval.cassette-miss" });
    expect(first(report)?.error?.message).toContain("action boundary-charge-action");
  });

  it("a recorded call with no input answers any call of its name", async () => {
    const file = cassette("any", [
      { boundary: "action", name: "boundary-charge-action", output: { text: "kept" } },
    ]);
    expect(first(await run(suiteOf(ChargeStart, { toolCassette: file })))?.passed).toBe(true);
  });

  it("a local action runs for real, and one that calls out past its deps is stopped", async () => {
    const before = outside.hits();
    const file = cassette("none", []);
    const local = await run(suiteOf(LocalStart, { toolCassette: file }));
    const rogue = await run(suiteOf(RogueStart, { toolCassette: file }));

    expect(first(local)?.passed).toBe(true);
    expect(world.local).toBe(1);
    expect(codeOf(rogue)).toBe("eval.network-blocked");
    expect(outside.hits()).toBe(before);
  });

  it("an unreadable cassette stops the suite before anything runs", async () => {
    await expect(
      run(suiteOf(LocalStart, { toolCassette: "missing.tool-cassette.json" })),
    ).rejects.toThrow("eval.tool-cassette-unreadable");
    expect(world.local).toBe(0);
  });
});

describe("#884: ToolEvalMode.Mock answers from the case's given", () => {
  const mocked = (start: Class, given?: EvalGiven): Class =>
    suiteOf(
      start,
      { toolEvalMode: ToolEvalMode.Mock },
      caseOf(given === undefined ? {} : { given }),
    );

  it("a tool, an MCP server's tool and an A2A agent take the answers given", async () => {
    const reports = [
      await run(mocked(DeskStart, { tools: [{ tool: LookupTool, returns: [{ text: "given" }] }] })),
      await run(
        mocked(NoteStart, {
          mcp: [{ server: NotesServer, tool: "read_note", returns: [{ text: "given" }] }],
        }),
      ),
      await run(
        mocked(QuoteStart, { a2a: [{ agent: QuotesAgent, returns: [{ text: "given" }] }] }),
      ),
    ];

    expect(reports.map((report) => first(report)?.error)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(world.tools).toBe(0);
  });

  it("a call nothing answers for fails the run: a tool's, and an outbound action's", async () => {
    const before = outside.hits();
    const tool = await run(mocked(DeskStart));
    const action = await run(mocked(ChargeStart));

    expect(first(tool)?.error).toMatchObject({ code: "eval.boundary-unstubbed" });
    expect(first(tool)?.error?.message).toContain("tool boundary-lookup-tool");
    expect(codeOf(action)).toBe("eval.boundary-unstubbed");
    expect(world.tools).toBe(0);
    expect(outside.hits()).toBe(before);
  });

  it("an answer no call took fails a run that passed", async () => {
    const report = await run(
      mocked(LocalStart, { tools: [{ tool: LookupTool, returns: [{ text: "given" }] }] }),
    );

    expect(first(report)?.passed).toBe(false);
    expect(first(report)?.error).toEqual({
      code: "eval.given-unused",
      message: "the case's given answers boundary-lookup-tool, and no call took the answer",
    });
  });
});

describe("#884: an action runs for real only when it says it changes nothing", () => {
  it("one that declares a write and has no deps is answered, or refused: it never runs", async () => {
    const kept = cassette("writer", [
      { boundary: "action", name: "boundary-writer-action", output: { text: "kept write" } },
    ]);
    const answered = await run(suiteOf(WriterStart, { toolCassette: kept }));
    const missed = await run(suiteOf(WriterStart, { toolCassette: cassette("empty", []) }));
    const mocked = await run(suiteOf(WriterStart, { toolEvalMode: ToolEvalMode.Mock }));

    expect(first(answered)?.passed).toBe(true);
    expect(codeOf(missed)).toBe("eval.cassette-miss");
    expect(codeOf(mocked)).toBe("eval.boundary-unstubbed");
    expect(world.wrote).toBe(0);
  });

  it("one that says nothing counts as one that writes, with no deps too; a reader does not", () => {
    class SilentAction {
      readonly told = "nothing";
    }

    expect(isEffectful(SilentAction, undefined, [])).toBe(true);
    expect(isEffectful(SilentAction, "idempotent", [])).toBe(true);
    expect(isEffectful(SilentAction, "read-only", [])).toBe(false);
    expect(isEffectful(ChargeAction, "read-only", [LiveBilling])).toBe(true);
  });

  it("a live run may not repeat the writer with no deps either", () => {
    expect(codes(suiteOf(WriterStart, { toolEvalMode: ToolEvalMode.Live, runs: 2 }))).toEqual([
      "eval.live-repeats-effect",
    ]);
  });
});

describe("#884: ToolEvalMode.Live reaches the real world, and never twice", () => {
  const live = { toolEvalMode: ToolEvalMode.Live } as const;

  /** Every MCP server answers with its own name. */
  const stubMcp: McpConnect = (bundle) => {
    for (const handle of bundle.mcpServers)
      handle.bind(() => Promise.resolve({ structuredContent: { text: handle.name }, content: [] }));
    return Promise.resolve({
      close: () => {
        for (const handle of bundle.mcpServers) handle.bind(undefined);
        return Promise.resolve();
      },
    });
  };

  async function onBuilt(
    suite: Class,
    options: EvalRunOptions,
    connectMcp?: McpConnect,
  ): Promise<EvalRunReport> {
    const built = await builtForEvalOf(BoundaryApplication, {
      processEnv,
      ...(connectMcp === undefined ? {} : { connectMcp }),
    });
    try {
      return await runSuiteOn(built, suite, options);
    } finally {
      await built.app.close();
    }
  }

  it("a live run of an action that reaches a read-only peer alone may repeat", () => {
    expect(codes(suiteOf(LocalStart, { ...live, runs: 3 }))).toEqual([]);
    expect(codes(suiteOf(NoteStart, { ...live, runs: 3 }))).toEqual([]);
    expect(codes(suiteOf(QuoteStart, { ...live, runs: 3 }))).toEqual([]);
    expect(codes(suiteOf(DeskStart, { ...live, runs: 3 }))).toEqual([]);
  });

  it("a start that asks a person through a channel may not repeat", () => {
    expect(codes(suiteOf(ApprovalStart, live))).toEqual([]);
    expect(codes(suiteOf(ApprovalStart, { ...live, runs: 2 }))).toEqual([
      "eval.live-repeats-effect",
    ]);
  });

  it("a live run calls the real service, once", async () => {
    const before = outside.hits();
    // the application's MCP server is a name nobody answers: a live attempt connects it, so a stub stands in
    const report = await onBuilt(suiteOf(ChargeStart, live), {}, stubMcp);

    expect(first(report)?.error).toBeUndefined();
    expect(first(report)?.passed).toBe(true);
    expect(outside.hits()).toBe(before + 1);
  });

  it("a live suite and a sandboxed one at once keep their MCP servers apart", async () => {
    const [asLive, asSandbox] = await Promise.all([
      onBuilt(suiteOf(NoteStart, { ...live, runs: 5 }), {}, stubMcp),
      run(suiteOf(NoteStart, { runs: 5 }), EvalRunMode.StabilityMeasurement),
    ]);

    expect(asLive.cases[0]?.passed).toBe(5);
    expect(asSandbox.cases[0]?.failed).toBe(5);
    expect(codeOf(asSandbox)).toBe("eval.network-blocked");
  });

  it("one that changes something is refused with the suite's own runs or variants", () => {
    expect(codes(suiteOf(ChargeStart, live))).toEqual([]);
    expect(codes(suiteOf(ChargeStart, { ...live, runs: 2 }))).toEqual(["eval.live-repeats-effect"]);
    expect(
      codes(
        suiteOf(ChargeStart, live, caseOf({ variants: [variant({ text: "8" }, mustClarify())] })),
      ),
    ).toEqual(["eval.live-repeats-effect"]);
  });

  it("and with what the run was asked for: --runs and --concurrency", async () => {
    const before = outside.hits();
    const suite = suiteOf(ChargeStart, live);

    await expect(onBuilt(suite, { runs: 2 })).rejects.toThrow("eval.live-repeats-effect");
    await expect(onBuilt(suite, { concurrency: 2 })).rejects.toThrow(
      /eval.live-repeats-effect[\s\S]*boundary-charge-action/u,
    );
    expect(outside.hits()).toBe(before);
  });
});

describe("#884: the options agree with the mode", () => {
  const file = "x.tool-cassette.json";
  const mismatch = ["eval.tool-eval-mode-options"];

  it("a cassette, a sandbox, given answers and a seed are each read by one mode only", () => {
    expect(codes(suiteOf(LocalStart, { toolEvalMode: ToolEvalMode.Cassette }))).toEqual(mismatch);
    expect(
      codes(suiteOf(LocalStart, { toolEvalMode: ToolEvalMode.Mock, toolCassette: file })),
    ).toEqual(mismatch);
    expect(codes(suiteOf(LocalStart, { toolCassette: file, sandbox: [FakeBilling] }))).toEqual(
      mismatch,
    );
    expect(
      codes(
        suiteOf(LocalStart, {}, caseOf({ given: { tools: [{ tool: LookupTool, returns: [] }] } })),
      ),
    ).toEqual(mismatch);
    expect(
      codes(suiteOf(LocalStart, { toolCassette: file }, caseOf({ given: { seed: { a: 1 } } }))),
    ).toEqual(mismatch);
  });

  it("a sandbox may be left out, and a seed needs none", () => {
    expect(codes(suiteOf(LocalStart, { toolEvalMode: ToolEvalMode.Sandbox }))).toEqual([]);
    expect(codes(suiteOf(LocalStart, {}, caseOf({ given: { seed: { a: 1 } } })))).toEqual([]);
  });

  it("boundaries need an instance of the attempt's own", async () => {
    const built = await builtForEvalOf(BoundaryApplication, { processEnv });
    try {
      await expect(
        runSuiteOn(built, suiteOf(LocalStart), { isolateAttempts: false }),
      ).rejects.toThrow("isolateAttempts is off");
    } finally {
      await built.app.close();
    }
  });
});

describe("#884: attempts at once keep their answers apart", () => {
  it("every case of a suite takes its own given", async () => {
    const cases = Array.from({ length: 4 }, (_none, at) =>
      caseOf({
        name: `case-${String(at)}`,
        given: {
          mcp: [{ server: NotesServer, tool: "read_note", returns: [{ text: String(at) }] }],
        },
      }),
    );
    const suite = suiteOf(NoteStart, { toolEvalMode: ToolEvalMode.Mock }, ...cases);
    const built = await builtForEvalOf(BoundaryApplication, { processEnv });
    try {
      const report = await runSuiteOn(built, suite, { concurrency: 4 });
      expect(report.cases.map(({ runResults }) => runResults[0]?.error)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      await built.app.close();
    }
  });

  it("the calls the checks read are the answered ones", async () => {
    const suite = suiteOf(
      DeskStart,
      { toolEvalMode: ToolEvalMode.Mock },
      caseOf({
        given: { tools: [{ tool: LookupTool, returns: [{ text: "given" }] }] },
        tools: { required: [toolCall(LookupTool, { text: "7" })] },
      }),
    );
    expect(first(await run(suite))?.passed).toBe(true);
  });
});
