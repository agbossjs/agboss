import { describe, expectTypeOf, it } from "vitest";
import type * as EvalModule from "../../src/eval/index.js";
import type { RetrievalExpectation as EvalSideExpectation } from "../../src/eval/index.js";
import type { EvalCase } from "../../src/eval/suite/cases.js";
import type { RetrievalExpectation } from "../../src/testing/index.js";

/** #887: an eval case and a test state a retrieval with the one contract. */
describe("the retrieval contract", () => {
  it("is the one of a test in an eval case", () => {
    expectTypeOf<EvalSideExpectation>().toEqualTypeOf<RetrievalExpectation>();
    expectTypeOf<EvalCase["retrieval"]>().toEqualTypeOf<RetrievalExpectation | undefined>();
    expectTypeOf<RetrievalExpectation["k"]>().toEqualTypeOf<number | undefined>();
  });

  it("has no eval-only twin", () => {
    // @ts-expect-error removed: `RetrievalExpectation` is the contract
    type Removed = EvalModule.EvalRetrievalExpectations;
    expectTypeOf<Removed>().toBeAny();
  });
});
