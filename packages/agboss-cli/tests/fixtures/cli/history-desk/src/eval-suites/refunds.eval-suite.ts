// prettier-ignore
import {
  EvalCascade,
  EvalSuite,
  evalCase,
  turn,
} from "@agboss/core/eval";
import { DeskWorkflowStart } from "../../../../../../../agboss/tests/flow/fixtures/eval-desk.fixture.js";

/**
 * #396 PR 8 — the refunds desk's suite beside `history-desk-application`: `agboss generate eval-case --from-execution` adds the
 * cases drafted from its kept executions here (the tests only plan it: `--dry-run`).
 */
@EvalSuite({
  name: "refunds-eval-suite",
  description: "Refunds are looked up and made",
  start: DeskWorkflowStart,
  cascade: EvalCascade.StopAtFirstFailure,
  cases: [
    evalCase({
      name: "refund-order-7",
      tenant: { tenantId: "acme", plan: "pro" },
      execution: { userId: "u-1" },
      turns: [turn({ text: "Refund order 7" })],
    }),
  ],
})
export class RefundsEvalSuite {}
