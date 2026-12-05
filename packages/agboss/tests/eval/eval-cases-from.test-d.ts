import { describe, expectTypeOf, it } from "vitest";
import type { EvalCase, EvalNodeSuiteOptions, EvalSuiteOptions } from "../../src/eval/index.js";

/** #888: type pins of `casesFrom`. */
describe("#888: type pins of casesFrom", () => {
  it("a suite names datasets by a path or a list of paths, and its cases are optional", () => {
    expectTypeOf<EvalSuiteOptions["casesFrom"]>().toEqualTypeOf<
      string | readonly string[] | undefined
    >();
    expectTypeOf<EvalNodeSuiteOptions["casesFrom"]>().toEqualTypeOf<
      string | readonly string[] | undefined
    >();
    expectTypeOf<EvalNodeSuiteOptions["cases"]>().toEqualTypeOf<readonly EvalCase[] | undefined>();
  });
});
