import { expectTypeOf, test } from "vitest";
import type { EvalRunResult, EvalStepTrace } from "../../src/eval/index.js";

test("a replayed visit or run says so (#863, #867): an optional boolean, absent means live", () => {
  expectTypeOf<EvalStepTrace["isReplayed"]>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<EvalRunResult["isReplayed"]>().toEqualTypeOf<boolean | undefined>();
});
