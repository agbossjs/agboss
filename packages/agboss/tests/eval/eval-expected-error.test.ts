/**
 * #886 (decision 105): a case that expects its last turn to fail — `expectedError` is an error code or
 * the class that carries one; the run passes when the last turn ends in exactly that error, and
 * anything else is `execution.error-mismatch`. Never beside `expectedStatus`, never on a node suite.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { EvalSuite, answerPause, evalCase, passTime, turn } from "../../src/eval/index.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { caseHashOf } from "../../src/eval/run/case-hash.js";
import { EvalCascade } from "../../src/eval/suite/checks.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import {
  ExpiryApplication,
  OwnerExternalTask,
  OwnerWorkflowStart,
  expiry,
  resetExpiry,
} from "../flow/fixtures/expiry.fixture.js";
import { PauseExpiration } from "../../src/channels/pause-expiration.js";

@EvalSuite({
  name: "expected-error-eval-suite",
  description: "Cases that expect the pause to expire",
  start: OwnerWorkflowStart,
  cases: [
    evalCase({
      name: "expires-by-class",
      input: { orderId: "e-1" },
      pauses: [passTime("11m")],
      expectedError: StepError.PauseExpired,
    }),
    evalCase({
      name: "expires-by-code",
      input: { orderId: "e-2" },
      pauses: [passTime("11m")],
      expectedError: "step.pause-expired",
    }),
    evalCase({
      name: "expects-another-error",
      input: { orderId: "e-3" },
      pauses: [passTime("11m")],
      expectedError: "limit.budget",
    }),
    evalCase({
      name: "is-answered-in-time",
      input: { orderId: "e-4" },
      pauses: [passTime("5m"), answerPause(OwnerExternalTask, { approved: true })],
      expectedError: StepError.PauseExpired,
    }),
    evalCase({
      name: "stays-paused",
      input: { orderId: "e-5" },
      pauses: [passTime("1m")],
      expectedError: StepError.PauseExpired,
    }),
  ],
})
class ExpectedErrorEvalSuite {}

let environment: TestEnvironment | undefined;
beforeEach(resetExpiry);
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

describe("#886: expectedError", () => {
  it("passes on the expected code, fails with execution.error-mismatch on anything else", async () => {
    const env = await TestEnvironment.of(ExpiryApplication, { storage: "listed" });
    environment = env;
    const built = await env.newApp();
    expiry.ownerBehavior = () => PauseExpiration.fail();

    const report = await runSuiteOn(built, ExpectedErrorEvalSuite, { runs: 1 });

    const run = (name: string) => report.cases.find((one) => one.name === name)?.runResults[0];
    for (const name of ["expires-by-class", "expires-by-code"])
      expect(run(name)).toMatchObject({
        passed: true,
        checks: [{ check: "expected-error", status: "passed" }],
      });
    expect(run("expects-another-error")).toMatchObject({
      passed: false,
      error: {
        code: "execution.error-mismatch",
        message:
          "the last turn failed with step.pause-expired, the case expects the error limit.budget",
      },
    });
    expect(run("is-answered-in-time")).toMatchObject({
      passed: false,
      error: { code: "execution.error-mismatch" },
    });
    expect(run("is-answered-in-time")?.error?.message).toContain("the last turn ended finished");
    expect(run("stays-paused")).toMatchObject({
      passed: false,
      error: { code: "execution.error-mismatch" },
    });
  }, 30_000);
});

describe("#886: expectedError in the suite's rules and the case's hash", () => {
  it("[eval.expected-error-invalid]: not beside expectedStatus, and a code", () => {
    const input = { orderId: "r" };
    @EvalSuite({
      name: "both-eval-suite",
      description: "both",
      start: OwnerWorkflowStart,
      cases: [
        evalCase({
          name: "both",
          input,
          expectedStatus: ExecutionStatus.Paused,
          expectedError: "step.pause-expired",
        }),
      ],
    })
    class BothEvalSuite {}
    @EvalSuite({
      name: "blank-eval-suite",
      description: "blank",
      start: OwnerWorkflowStart,
      cases: [evalCase({ name: "blank", input, expectedError: " " })],
    })
    class BlankEvalSuite {}
    @EvalSuite({
      name: "fine-eval-suite",
      description: "fine",
      start: OwnerWorkflowStart,
      cases: [evalCase({ name: "fine", input, expectedError: StepError.PauseExpired })],
    })
    class FineEvalSuite {}

    expect(() => checkEvalSuite(ExpiryApplication, BothEvalSuite)).toThrow(
      /\[eval\.expected-error-invalid\] both-eval-suite: case "both" — expectedError and expectedStatus are exclusive/u,
    );
    expect(() => checkEvalSuite(ExpiryApplication, BlankEvalSuite)).toThrow(
      /\[eval\.expected-error-invalid\]/u,
    );
    expect(() => checkEvalSuite(ExpiryApplication, FineEvalSuite)).not.toThrow();
  });

  it("the case's hash tells an expectedError apart, and no other case's hash changes", () => {
    const turns = [turn({ orderId: "h" })];
    const hash = (written: ReturnType<typeof evalCase>) =>
      caseHashOf(written, { judges: [], tools: undefined }, EvalCascade.RunAll);
    const base = hash(evalCase({ name: "c", turns }));
    const expects = hash(evalCase({ name: "c", turns, expectedError: StepError.PauseExpired }));

    expect(expects).not.toBe(base);
    expect(expects).not.toBe(hash(evalCase({ name: "c", turns, expectedError: "limit.budget" })));
    expect(expects).toBe(hash(evalCase({ name: "c", turns, expectedError: "step.pause-expired" })));
  });
});
