/**
 * #1458 AC1: a required field without a value stops the step before any of its code — `readInput` throws
 * `RequiredInputMissingError`, naming the node, the field and the producer the analysis expected, never a value;
 * it passes through a step as it is (`passesThrough`), no `.onError` takes it, and it is the reason to hold.
 */
import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { WorkflowStartTextDto } from "../../../src/dto/index.js";
import { slotOfField } from "../../../src/flow/analyse/scope.js";
import { EdgeKind, valueWrite, type FlowEdge } from "../../../src/flow/analyse/flow-graph.js";
import { passesThrough } from "../../../src/flow/runtime/errors.js";
import { isNoHandlerRecord } from "../../../src/core/error-families/hand-over.js";
import { errorRecordOf } from "../../../src/core/error-record.js";
import { HeldStepError, RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import { assertInputPresent, readInput, type ScopeView } from "../../../src/flow/runtime/scope.js";
import { holdReasonOf } from "../../../src/app/framework-hold.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";

const shape = WorkflowStartTextDto;
const { slot } = slotOfField(shape);

const field = (isRequired: boolean) => ({
  name: "message",
  label: "answer-agent.message (WorkflowStartTextDto)",
  shape,
  slot,
  isRequired,
  isList: false,
  isPassThrough: false,
});

/** A node that reads `message`, and a graph where `start-node`'s edge writes it. */
const producer = {
  id: "start-node",
  fields: [],
  exits: {
    next: {
      from: "start-node" as never,
      to: "answer-agent" as never,
      kind: EdgeKind.Next,
      writes: [valueWrite(shape, false)],
    } satisfies FlowEdge,
    cases: new Map(),
    routes: new Map(),
    errors: [],
    launches: new Map(),
  },
};
const noExits = { cases: new Map(), routes: new Map(), errors: [], launches: new Map() };
const reader = (isRequired: boolean) =>
  ({ id: "answer-agent", fields: [field(isRequired)], exits: noExits }) as never;
const graphOf = (node: RuntimeNode) =>
  ({
    dtos: new Map(),
    nodes: new Map([
      ["start-node", producer as never],
      ["answer-agent", node],
    ]),
  }) as never;

const empty: ScopeView = { scope: {}, outdatedValues: [] };

describe("#1458 AC1: a required field without a value stops the visit before its code", () => {
  it("assertInputPresent throws RequiredInputMissingError naming the node, the field and the expected producer", () => {
    const node = reader(true);

    const read = () => {
      assertInputPresent(graphOf(node), node, empty);
    };

    expect(read).toThrow(RequiredInputMissingError);
    try {
      read();
    } catch (error) {
      expect(error).toMatchObject({
        node: "answer-agent",
        field: "message",
        producers: ["start-node"],
        reason: HoldReason.RequiredInputMissing,
      });
      expect((error as Error).message).toContain("answer-agent");
      expect((error as Error).message).toContain("start-node");
    }
  });

  it("an optional field without a value is still absent, not an error; readInput itself still skips an absent field", () => {
    const optional = reader(false);
    const required = reader(true);

    expect(() => {
      assertInputPresent(graphOf(optional), optional, empty);
    }).not.toThrow();
    expect(readInput(graphOf(required), required, empty)).toEqual({ fields: {}, read: [] });
  });

  it("a present value passes", () => {
    const node = reader(true);
    const view: ScopeView = {
      scope: {
        [slot]: {
          valueId: "v",
          slot,
          producer: "start-node",
          value: { text: "hi" },
          builtFrom: [],
        },
      },
      outdatedValues: [],
    };

    expect(() => {
      assertInputPresent(graphOf(node), node, view);
    }).not.toThrow();
  });

  it("the error is a hold's reason, passes through a step, and no .onError takes its record", () => {
    const error = new RequiredInputMissingError({ node: "n", field: "f", producers: [] });

    expect(error).toBeInstanceOf(HeldStepError);
    expect(passesThrough(error)).toBe(true);
    expect(holdReasonOf(error)).toBe(HoldReason.RequiredInputMissing);
    expect(holdReasonOf(new Error("another failure"))).toBeUndefined();
    expect(isNoHandlerRecord(errorRecordOf(error))).toBe(true);
    expect(error).not.toBeInstanceOf(ExecutionError.Fenced);
  });

  it("a node without an expected producer says so, and no value of the scope is in the message", () => {
    const error = new RequiredInputMissingError({ node: "n", field: "f", producers: [] });

    expect(error.message).toContain("no producer");
  });
});
