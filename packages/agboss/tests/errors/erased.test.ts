/**
 * `ExecutionError.Erased` (#1336, ADR-0037, Decision 81): a write refused because its tree was erased is
 * neither a hand-over (no instance continues an erased tree) nor a cancel (no undo runs), no `.onError` takes
 * it, and it passes through a step's code as it is.
 */
import { describe, expect, it } from "vitest";
import * as stores from "../../src/stores/index.js";
import { isHandedOver } from "../../src/app/handed-over.js";
import { errorRecordOf } from "../../src/core/error-record.js";
import {
  HAND_OVER_KINDS,
  isHandOverError,
  isHandOverRecord,
} from "../../src/core/error-families/hand-over.js";
import { ExecutionError, ExecutionErrorKind } from "../../src/core/error-families/run-errors.js";
import { isExecutionCancelled } from "../../src/core/execution-cancelled.js";
import { passesThrough } from "../../src/flow/runtime/errors.js";
import { errorHandlerOf } from "../../src/flow/runtime/graph-model.js";
import type { ComponentName } from "../../src/flow/registry.js";
import { EdgeKind, type FlowEdge } from "../../src/flow/analyse/flow-graph.js";

const key = {
  scopeKey: "acme:root-1",
  tenantId: "acme",
  leaseExecutionId: "child-1",
  token: 3,
  name: "charge",
} as const;

describe("ExecutionError.Erased", () => {
  it("has its own kind and code, and is no hand-over kind", () => {
    const erased = stores.erasedFencedOf(key);

    expect(erased).toBeInstanceOf(ExecutionError.Erased);
    expect(erased.kind).toBe(ExecutionErrorKind.Erased);
    expect(erased.code).toBe("execution.erased");
    expect(HAND_OVER_KINDS.has(erased.kind)).toBe(false);
    expect(isHandOverError(erased)).toBe(false);
    expect(isHandedOver(erased)).toBe(false);
    expect(isHandOverRecord(errorRecordOf(erased))).toBe(false);
  });

  it("is no cancel: no undo is owed", () => {
    expect(isExecutionCancelled(stores.erasedFencedOf(key))).toBe(false);
  });

  it("is built with the facts of the refused write, the root named by the key or else its own lease execution, and never a business key", () => {
    const erased = stores.erasedFencedOf({ ...key, rootExecutionId: "root-1" });

    expect(erased).toMatchObject({
      scopeKey: "acme:root-1",
      tenantId: "acme",
      rootExecutionId: "root-1",
      leaseExecutionId: "child-1",
      token: 3,
      effect: "charge",
    });
    expect(erased.message).toBe(
      '"charge" of execution root-1 was refused: its tree was erased — nothing was written or sent',
    );
    expect(stores.erasedFencedOf(key).rootExecutionId).toBe("child-1");
    expect(new ExecutionError.Erased({}).message).toBe(
      "the execution was erased and its writes are refused",
    );
  });

  it("passes through a step's code, never wrapped in the step's error", () => {
    expect(passesThrough(stores.erasedFencedOf(key))).toBe(true);
    expect(passesThrough(new Error("plain"))).toBe(false);
  });

  it("no .onError takes it, not even a catch-all one", () => {
    const catchAll: FlowEdge = {
      from: "a" as ComponentName,
      to: "b" as ComponentName,
      kind: EdgeKind.Error,
      writes: [],
      error: Error,
    };
    const exits = { errors: [catchAll] };

    expect(errorHandlerOf(exits, errorRecordOf(new Error("plain")))).toBe(catchAll);
    expect(errorHandlerOf(exits, errorRecordOf(stores.erasedFencedOf(key)))).toBeUndefined();
  });
});
