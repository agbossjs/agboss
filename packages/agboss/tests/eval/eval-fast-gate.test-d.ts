import { describe, expectTypeOf, it } from "vitest";
import type {
  EvalCaseReport,
  EvalPassOutcome,
  EvalRunMode,
  EvalRunReport,
  EvalRunSummary,
  EvalStopReason,
  EvalSuiteOptions,
} from "../../src/eval/index.js";
import type { EvalCasePasses } from "../../src/eval/run/comparison.js";
import type { EvalRunOptions } from "../../src/eval/run/run-suite.js";
import type { EvalWorkers } from "../../src/eval/run/eval-workers.js";
import type { SpendMeter } from "../../src/eval/run/spend-meter.js";
import type { RunEvalSuiteOptions } from "../../src/eval/run/public-run.js";

/** #864: type pins of the fast gate, the stability measurement and the unknown pass@k. */
describe("#864: type pins", () => {
  it("pass@k and pass^k are one type, known or unknown", () => {
    expectTypeOf<EvalPassOutcome>().toEqualTypeOf<boolean | "unknown">();
    expectTypeOf<EvalCaseReport["passAtK"]>().toEqualTypeOf<EvalPassOutcome>();
    expectTypeOf<EvalCaseReport["passHatK"]>().toEqualTypeOf<EvalPassOutcome>();
  });

  it("a case keeps planned, executed, failed and skipped runs apart", () => {
    expectTypeOf<EvalCaseReport["planned"]>().toEqualTypeOf<number>();
    expectTypeOf<EvalCaseReport["executed"]>().toEqualTypeOf<number>();
    expectTypeOf<EvalCaseReport["failed"]>().toEqualTypeOf<number>();
    expectTypeOf<EvalCaseReport["skipped"]>().toEqualTypeOf<number>();
    expectTypeOf<EvalCaseReport["stopReason"]>().toEqualTypeOf<EvalStopReason | undefined>();
    // @ts-expect-error a case's `runs` is `planned` and `executed` (#864)
    expectTypeOf<EvalCaseReport["runs"]>().toBeNumber();
  });

  it("a comparison keeps the runs that ran and the runs planned", () => {
    expectTypeOf<keyof EvalCasePasses>().toEqualTypeOf<"passed" | "executed" | "planned">();
  });

  it("the report names its mode, the summary counts the skips", () => {
    expectTypeOf<EvalRunReport["mode"]>().toEqualTypeOf<EvalRunMode>();
    expectTypeOf<EvalRunSummary["passAtKUnknown"]>().toEqualTypeOf<number>();
    expectTypeOf<EvalRunSummary["skippedRuns"]>().toEqualTypeOf<number>();
  });

  it("runs, the mode and the variants are optional to ask for", () => {
    expectTypeOf<EvalRunOptions["runs"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<EvalRunOptions["mode"]>().toEqualTypeOf<EvalRunMode | undefined>();
    expectTypeOf<RunEvalSuiteOptions["mode"]>().toEqualTypeOf<EvalRunMode | undefined>();
    expectTypeOf<EvalSuiteOptions["runs"]>().toEqualTypeOf<number | undefined>();
  });

  it("a run takes its concurrency, a pool of workers or a meter shared with other suites (#864 part 2)", () => {
    expectTypeOf<EvalRunOptions["concurrency"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<EvalRunOptions["workers"]>().toEqualTypeOf<EvalWorkers | undefined>();
    expectTypeOf<EvalRunOptions["meter"]>().toEqualTypeOf<SpendMeter | undefined>();
  });
});
