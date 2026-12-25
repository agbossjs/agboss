/**
 * #884 — what a second run of a suite may not do: replay a step past a refusal (`--replay-unchanged`), or repeat a live
 * effect through a comparison. And what passes the block of an attempt: the export of spans, the framework's and the application's.
 */
import type { TracerProvider } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import {
  EvalSuite,
  ToolEvalMode,
  compareEvalSuite,
  evalCase,
  runEvalSuite,
  type EvalGiven,
  type EvalRunReport,
} from "../../src/eval/index.js";
import type { ReplayEntry } from "../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../src/eval/replay/last.js";
import { judgeThroughReplay, markVerdict } from "../../src/eval/replay/judge-replay.js";
import { replayManifestOf } from "../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../src/eval/replay/session.js";
import { builtForEvalOf } from "../../src/eval/run/attempt-isolation.js";
import { EvalCheckKind } from "../../src/eval/run/report.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { CheckStatus } from "../../src/eval/suite/checks.js";
import { installAlsContext } from "../logging/als-context.helper.js";
import { asFixture } from "../helpers/as-fixture.js";
import {
  BoundaryApplication,
  ChargeStart,
  DeskStart,
  LocalStart,
  LookupTool,
  world,
} from "./fixtures/boundary-desk.fixture.js";
import { countingHttp, type Counted } from "./shadow/world.js";

const processEnv = {
  BOUNDARY_PII_SECRET: "eval-repeats-test-pii-secret-0123456789",
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "eval-repeats-test-idempotency-secret-0123456789",
};

let outside: Counted;

beforeAll(async () => {
  outside = await countingHttp();
  world.url = outside.url;
  world.modelUrl = "";
});

afterAll(() => outside.close());

beforeEach(() => {
  world.local = 0;
  world.tools = 0;
  world.tracer = undefined;
});

function suiteOf(start: Class, toolEvalMode: ToolEvalMode, given?: EvalGiven): Class {
  @EvalSuite({
    name: "repeats-eval-suite",
    start,
    toolEvalMode,
    cases: [
      evalCase({ name: "one", input: { text: "7" }, ...(given === undefined ? {} : { given }) }),
    ] as never,
  })
  class RepeatsEvalSuite {}
  return RepeatsEvalSuite;
}

const first = (report: EvalRunReport) => report.cases[0]?.runResults[0];

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
}

const manifest = replayManifestOf({ core: "a".repeat(64) });

const sessionOf = (store: ReplayStore): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => new Date("2026-12-05T12:00:00.000Z"),
  store,
  caseIdentityOf: () => "c".repeat(64),
  manifestOfNode: () => undefined,
  manifestOfStep: () => manifest,
  manifestOfJudge: () => manifest,
  decisions: [],
});

async function replaying(suite: Class, store: ReplayStore) {
  const replay = sessionOf(store);
  const built = await builtForEvalOf(BoundaryApplication, { processEnv });
  try {
    return { run: first(await runSuiteOn(built, suite, { replay })), decisions: replay.decisions };
  } finally {
    await built.app.close();
  }
}

describe("#884: --replay-unchanged and a refused call", () => {
  it("a run whose tool was refused records nothing: the next one fails the same way", async () => {
    const store = new MemoryStore();
    const suite = suiteOf(DeskStart, ToolEvalMode.Mock);
    const one = await replaying(suite, store);
    const two = await replaying(suite, store);

    // the model answered over the tool's error, so the execution finished: only the refusal fails it
    expect(one.run?.finish).toBe("boundary-workflow-finish");
    expect(one.run).toMatchObject({ passed: false, error: { code: "eval.boundary-unstubbed" } });
    expect(two.run).toMatchObject({ passed: false, error: { code: "eval.boundary-unstubbed" } });
    expect(two.decisions).toMatchObject([{ outcome: "live", reason: "not-recorded" }]);
    expect(store.files.size).toBe(0);
  });

  it("a step that took one of the case's answers is run again: a replay would leave it to the next step", async () => {
    const store = new MemoryStore();
    const suite = suiteOf(DeskStart, ToolEvalMode.Mock, {
      tools: [{ tool: LookupTool, returns: [{ text: "given" }] }],
    });
    const one = await replaying(suite, store);
    const two = await replaying(suite, store);

    expect(one.run).toMatchObject({ passed: true });
    expect(two.decisions).toMatchObject([{ outcome: "live", reason: "not-recorded" }]);
    expect(two.run).toMatchObject({ passed: true });
  });

  it("a judge's verdict of a refused run is not kept either", async () => {
    const verdictOver = async (refusal: unknown) => {
      const store = new MemoryStore();
      const attempt = { refusal: () => refusal, answered: () => 0 };
      const ask = { replay: sessionOf(store), suite: "s", caseName: "c", run: 1, attempt };
      const turn = asFixture<Parameters<typeof judgeThroughReplay>[2]>({
        output: "text",
        task: "task",
        toolCalls: [],
        retrievals: [],
        history: [],
      });
      await judgeThroughReplay(ask, "kind-judge", turn, () =>
        Promise.resolve(
          markVerdict({
            check: "kind-judge",
            kind: EvalCheckKind.Judge,
            status: CheckStatus.Passed,
          }),
        ),
      );
      return store.files.size;
    };

    expect(await verdictOver({ code: "eval.network-blocked" })).toBe(0);
    expect(await verdictOver(undefined)).toBeGreaterThan(0);
  });
});

describe("#884: a comparison repeats a live suite", () => {
  const variants = [{ name: "base" }, { name: "candidate" }];

  it("one whose effects would happen once per variant is refused before the first run", async () => {
    const before = outside.hits();

    await expect(
      compareEvalSuite(BoundaryApplication, suiteOf(ChargeStart, ToolEvalMode.Live), {
        variants,
        processEnv,
      }),
    ).rejects.toThrow(/eval.live-repeats-effect[\s\S]*boundary-charge-action/u);
    expect(outside.hits()).toBe(before);
  });

  it("one that stays inside its boundaries is compared", async () => {
    const compared = await compareEvalSuite(
      BoundaryApplication,
      suiteOf(LocalStart, ToolEvalMode.Sandbox),
      { variants, processEnv },
    );

    expect(compared.variants.map(({ report }) => first(report)?.passed)).toEqual([true, true]);
  });
});

describe("#884: the export of spans leaves an attempt", () => {
  /** Sends every span to the test's server, as an OTLP exporter does. */
  const exporter: SpanExporter = {
    export: (_spans: ReadableSpan[], done) => {
      fetch(world.url, { method: "POST" }).then(
        () => {
          done({ code: ExportResultCode.SUCCESS });
        },
        (error: unknown) => {
          done({ code: ExportResultCode.FAILED, error: error as Error });
        },
      );
    },
    shutdown: () => Promise.resolve(),
  };
  const providerOf = (): TracerProvider =>
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

  it("the framework's own spans are sent, and the run passes", async () => {
    const before = outside.hits();
    const report = await runEvalSuite(
      BoundaryApplication,
      suiteOf(LocalStart, ToolEvalMode.Sandbox),
      { processEnv, tracerProvider: providerOf() },
    );

    expect(first(report)?.error).toBeUndefined();
    expect(first(report)?.passed).toBe(true);
    await vi.waitFor(() => {
      expect(outside.hits()).toBeGreaterThan(before);
    });
  });

  it("a span the application ends inside a step is sent under the SDK's own mark", async () => {
    const before = outside.hits();
    const remove = installAlsContext();
    try {
      world.tracer = providerOf().getTracer("the application");
      const report = await runEvalSuite(
        BoundaryApplication,
        suiteOf(LocalStart, ToolEvalMode.Sandbox),
        { processEnv },
      );

      expect(first(report)?.error).toBeUndefined();
      expect(first(report)?.passed).toBe(true);
      // the exporter sends beside the run, which does not wait for it
      await vi.waitFor(() => {
        expect(outside.hits()).toBeGreaterThan(before);
      });
      expect(outside.hits()).toBe(before + 1);
    } finally {
      remove();
    }
  });
});
