import { describe, expect, it } from "vitest";
import { damagedCall } from "../../../src/app/hold-reason.js";
import { ApplicationStoppingError } from "../../../src/core/errors.js";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { childFailureOf, type EndedChild } from "../../../src/flow/runtime/child-exit.js";
import {
  CarriedOrder,
  carriedRecordsOf,
  carryRecords,
} from "../../../src/flow/runtime/carried-records.js";
import {
  executionScopeOf,
  stepScopeOf,
  type CarryScope,
} from "../../../src/flow/runtime/carried-scope.js";
import { carrySpend, unrecordedSpendOf } from "../../../src/flow/runtime/carried-spend.js";
import { passThroughStops } from "../../../src/flow/runtime/launch/branch-end.js";
import { bareRecordOf, ComponentKind } from "../../../src/flow/runtime/records.js";
import type { JudgeVerdictRecord } from "../../../src/flow/runtime/step-records.js";
import { risenFromStep } from "../../../src/flow/runtime/visit-failure.js";
import { usd } from "../../../src/units/index.js";
import { testFrame } from "../../helpers/frame.js";

/**
 * #1763 × #899: a step, a branch and a child that met a hold run again once it is lifted, so no record of the visit goes
 * on with the error; what they spent does, to the execution above, whose pass writes it to the ledger.
 */

const spent: UsageRecord = {
  provider: "test-provider",
  ...ZERO_USAGE,
  caller: "agent:a",
  model: "m",
  costUsd: usd(1),
  costSource: CostSource.Api,
};

const verdict: JudgeVerdictRecord = {
  judge: bareRecordOf("tone-judge", ComponentKind.Judge),
  attempt: 0,
  passed: false,
};

/** A hold that carries a call's cost and a record of the visit in `scope`. */
function heldIn(scope: CarryScope): Error {
  const held = damagedCall(new Error("the row is damaged"));
  carrySpend(held, [spent], scope);
  carryRecords(held, { judgeVerdicts: [verdict] }, CarriedOrder.After, scope);
  return held;
}

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("a hold takes up what was spent, and no record", () => {
  const frame = testFrame();
  const step = stepScopeOf(frame);
  const execution = executionScopeOf(frame.execution.executionId);

  it.each([
    ["a step", (held: Error) => risenFromStep(frame, held, held)],
    [
      "a branch",
      (held: Error) =>
        thrownBy(() => {
          passThroughStops(undefined, "exec-1", held, frame);
        }),
    ],
  ])("%s: to its execution, once", (_, risen) => {
    const held = heldIn(step);

    expect(risen(held)).toBe(held);

    expect(unrecordedSpendOf(held, execution)).toEqual([spent]);
    expect(unrecordedSpendOf(held, step)).toEqual([]);
    expect(carriedRecordsOf(held, execution).judgeVerdicts).toEqual([]);
    expect(carriedRecordsOf(held, step).judgeVerdicts).toEqual([]);
  });

  it("a branch handed over: on the hand-over, to its execution", () => {
    const stopping = new ApplicationStoppingError({ message: "stopping" });
    const error = heldIn(step);

    const risen = thrownBy(() => {
      passThroughStops({ signal: AbortSignal.abort(stopping) }, "exec-1", error, frame);
    });

    expect(risen).toBe(stopping);
    expect(unrecordedSpendOf(stopping, execution)).toEqual([spent]);
    expect(unrecordedSpendOf(error, step)).toEqual([]);
  });

  it("a branch that never began its visit: the hold as it is", () => {
    const held = heldIn(step);

    const risen = thrownBy(() => {
      passThroughStops(undefined, "exec-1", held);
    });

    expect(risen).toBe(held);
  });

  it("a child: to its parent's step, once", () => {
    const child = executionScopeOf("child-1");
    const held = heldIn(child);
    const ended: EndedChild = {
      identity: {
        executionId: "child-1",
        parentExecutionId: frame.execution.executionId,
        rootExecutionId: frame.execution.executionId,
        inheritedUsage: 0,
      },
      depth: 1,
      workflow: { name: "pay", version: "v1", startedVersion: "v1", configHash: "h" },
      launchedBy: { nodeId: "pay", visitNumber: 1 },
      start: "pay-start",
      input: {},
      records: { components: new Map(), graph: { nodes: new Map(), dtos: new Map() } },
    };

    const risen = thrownBy(() => childFailureOf(held, ended, [], new AbortController().signal));

    expect(risen).toBe(held);
    expect(unrecordedSpendOf(held)).toEqual([spent]);
    expect(unrecordedSpendOf(held, child)).toEqual([]);
    expect(carriedRecordsOf(held, child).judgeVerdicts).toEqual([]);
  });
});
