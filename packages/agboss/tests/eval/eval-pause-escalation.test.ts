/**
 * #1609: an expiry that reassigns is due by the case's business clock, which `passTime` moves: judged by the runtime's clock
 * the store found the deadline still ahead and refused the move, so the pause never escalated and the handler was asked anew.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { PauseExpiration } from "../../src/channels/pause-expiration.js";
import { EvalSuite, evalCase, passTime } from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { hours } from "../../src/units/index.js";
import {
  ExpiryApplication,
  ExpiryWorkflowStart,
  expiry,
  resetExpiry,
} from "../flow/fixtures/expiry.fixture.js";

const START = "2026-03-02T09:00:00.000Z";

@EvalSuite({
  name: "escalation-eval-suite",
  description: "A manager's question, 24 hours, then the deputy's, 2 hours",
  start: ExpiryWorkflowStart,
  cases: [
    evalCase({
      name: "escalated",
      given: { now: START },
      input: { orderId: "e-1" },
      pauses: [passTime(hours(25))],
      expectedStatus: ExecutionStatus.Paused,
    }),
    evalCase({
      name: "escalated-and-answered-by-nobody",
      given: { now: START },
      input: { orderId: "e-2" },
      pauses: [passTime(hours(25)), passTime(hours(3))],
      expectedStatus: ExecutionStatus.Paused,
    }),
  ],
})
class EscalationEvalSuite {}

let environment: TestEnvironment | undefined;

beforeEach(resetExpiry);
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

it("a deadline passed by passTime reassigns the pause once, with a deadline counted from the case's time", async () => {
  environment = await TestEnvironment.of(ExpiryApplication, { storage: "listed" });
  const built = await environment.newApp();
  expiry.behavior = (ask) =>
    ask.assignees === undefined
      ? PauseExpiration.reassign({ assignees: ["deputy"], timeout: hours(2) })
      : PauseExpiration.fail();

  const report = await runSuiteOn(built, EscalationEvalSuite, { runs: 1 });

  const askedOf = (orderId: string) =>
    expiry.asked
      .filter((ask) => ask.input.orderId === orderId)
      .map((ask) => [ask.assignees, ask.expiresAt.toISOString()]);
  expect(report.cases.map((one) => [one.name, one.runResults[0]?.passed])).toEqual([
    ["escalated", true],
    ["escalated-and-answered-by-nobody", true],
  ]);
  expect(askedOf("e-1")).toEqual([[undefined, "2026-03-03T09:00:00.000Z"]]);
  // 25 hours in, the deputy got 2 hours: until 12:00 the next day, passed 3 hours later
  expect(askedOf("e-2")).toEqual([
    [undefined, "2026-03-03T09:00:00.000Z"],
    [["deputy"], "2026-03-03T12:00:00.000Z"],
  ]);
  // only the deputy's expiry failed the step: its side path asks the director
  expect(expiry.directorAsked.map((ask) => ask.input.orderId)).toEqual(["e-2"]);
});
