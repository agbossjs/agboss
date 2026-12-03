/** #887: what a judge reads of retrievals and history, and what a removed form no longer is. */
import { describe, expectTypeOf, it } from "vitest";
import type { HistoryTurn, JudgeInput, RagCallRecord } from "../../src/index.js";
import { PlainTextDto } from "../../src/dto/index.js";
import { ragCallsOf } from "../../src/flow/runtime/rag-calls.js";
import type { ExecutionOutput } from "../../src/app/types.js";
import { Policies } from "./fixtures/rag-judge.workflow.js";

describe("retrievals and history", () => {
  it("are read-only lists of the public records", () => {
    expectTypeOf<JudgeInput<PlainTextDto>["retrievals"]>().toEqualTypeOf<
      readonly RagCallRecord[]
    >();
    expectTypeOf<JudgeInput<PlainTextDto>["history"]>().toEqualTypeOf<readonly HistoryTurn[]>();
    expectTypeOf<ExecutionOutput["retrievals"]>().toEqualTypeOf<readonly RagCallRecord[]>();
    expectTypeOf(ragCallsOf(Policies, [])).toEqualTypeOf<readonly RagCallRecord[]>();
  });

  it("are not writable", () => {
    const input = {} as JudgeInput<PlainTextDto>;
    // @ts-expect-error -- a judge reads the retrievals, never changes them
    input.retrievals = [];
    const [first] = input.retrievals;
    // @ts-expect-error -- a retrieval record is data
    if (first) first.query = "other";
  });
});
