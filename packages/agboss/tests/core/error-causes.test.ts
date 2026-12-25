/**
 * #1930 (AC2) — the shared cause-chain helper stops at the first repeat, caps long chains without a
 * loop, survives throwing getters, handles non-Error causes and `AggregateError.errors`, and every
 * place that walks causes uses it safely.
 */
import { describe, expect, it } from "vitest";
import {
  errorCausesOf,
  errorChainOf,
  MAX_ERROR_WALK,
  safeErrorProperty,
} from "../../src/core/error-causes.js";
import {
  errorRecordFromDurable,
  errorRecordOf,
  RecordedError,
} from "../../src/core/error-record.js";
import { resolutionOfEnd } from "../../src/app/tree-end-pauses.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import {
  ownValuesHidden,
  quotedValuesHidden,
  rememberQuoted,
} from "../../src/pii/known-records.js";
import { Text } from "../../src/dto/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { chainOf } from "../../src/core/diagnostics/error-report.js";
import { ExecutionPausedError, isPause } from "../../src/app/lease-stopped.js";
import { isStop } from "../../src/app/interrupt-requests.js";
import { deferredCauseOf, deferredPause } from "../../src/app/deferred-end.js";
import { errorNamesOf } from "../../src/app/error-names.js";
import { errorOfClass } from "../../src/app/handed-over-error.js";
import { isWithdrawn } from "../../src/flow/runtime/launch/withdrawn-pauses.js";
import { isExpiredPause } from "../../src/flow/runtime/launch/expired-branch.js";
import { factOf } from "../../src/models/transport/failed-call.js";
import { causesOf as failoverCausesOf } from "../../src/models/failover-error.js";
import { remoteKindOf } from "../../src/graph/agent-loop/tool-error-hooks.js";
import { isUnknownOutcome } from "../../src/testing/faults/fixture/unknown-outcome.js";
import { refuserOf } from "../../src/testing/fuzz/refused-files.js";
import { rpcCodeOf } from "../../src/a2a/client/a2a-wire-errors.js";

const MAX_READS = 20;

function cyclicPair(maxReads = MAX_READS): { first: Error; second: Error; reads: () => number } {
  let count = 0;
  const first = new Error("first");
  const second = new Error("second", { cause: first });
  Object.defineProperty(first, "cause", {
    configurable: true,
    get() {
      count += 1;
      if (count > maxReads) throw new Error("cause-loop-read-limit");
      return second;
    },
  });
  return { first, second, reads: () => count };
}

function longChain(length: number): { head: Error; reads: () => number } {
  let count = 0;
  let current = new Error("tail");
  for (let i = length - 1; i >= 0; i -= 1) {
    const next = new Error(`e-${String(i)}`);
    const target = current;
    Object.defineProperty(next, "cause", {
      configurable: true,
      get() {
        count += 1;
        return target;
      },
    });
    current = next;
  }
  return { head: current, reads: () => count };
}

function throwingCauseError(): Error {
  const err = new Error("outer");
  Object.defineProperty(err, "cause", {
    get() {
      throw new Error("getter exploded");
    },
  });
  return err;
}

describe("#1930 AC2: errorCausesOf / errorChainOf", () => {
  it("stops at the first repeat in a self-cycle and a two-node cycle", () => {
    const self = new Error("self");
    let selfReads = 0;
    Object.defineProperty(self, "cause", {
      get() {
        selfReads += 1;
        if (selfReads > MAX_READS) throw new Error("cause-loop-read-limit");
        return self;
      },
    });
    expect([...errorChainOf(self)]).toEqual([self]);
    expect(selfReads).toBe(1);

    const { first, second, reads } = cyclicPair();
    expect([...errorChainOf(first)]).toEqual([first, second]);
    expect(reads()).toBe(1);
  });

  it("caps a very long chain without a loop", () => {
    const { head, reads } = longChain(50_000);
    const walked = [...errorChainOf(head)];

    expect(walked).toHaveLength(MAX_ERROR_WALK);
    expect(reads()).toBe(MAX_ERROR_WALK - 1);
  });

  it("handles AggregateError.errors cycles and diamond DAGs once per object", () => {
    const leaf = new Error("leaf");
    const agg = new AggregateError([leaf], "all");
    agg.errors.push(agg);
    agg.cause = agg;

    expect([...errorChainOf(agg, { includeErrors: true })]).toEqual([agg, leaf]);

    let node: Error = new Error("bottom");
    for (let i = 0; i < 40; i += 1) node = new AggregateError([node, node], `d-${String(i)}`);
    expect([...errorChainOf(node, { includeErrors: true })].length).toBeLessThanOrEqual(
      MAX_ERROR_WALK,
    );
  });

  it("survives getters that throw for cause, errors, name, message and details", () => {
    const err = throwingCauseError();
    expect(safeErrorProperty(err, "cause")).toBeUndefined();
    expect([...errorChainOf(err)]).toEqual([err]);

    const agg = new AggregateError([], "agg");
    Object.defineProperty(agg, "errors", {
      get() {
        throw new Error("errors getter exploded");
      },
    });
    expect([...errorChainOf(agg, { includeErrors: true })]).toEqual([agg]);

    const badFields = new Error("ok");
    Object.defineProperty(badFields, "name", {
      get() {
        throw new Error("name exploded");
      },
    });
    Object.defineProperty(badFields, "message", {
      get() {
        throw new Error("message exploded");
      },
    });
    Object.defineProperty(badFields, "details", {
      get() {
        throw new Error("details exploded");
      },
    });
    expect(errorRecordOf(badFields)).toMatchObject({ name: "Error", message: "" });
  });

  it("handles non-Error causes and optional plain objects", () => {
    const withText = new Error("outer", { cause: "plain text" });
    expect([...errorChainOf(withText)]).toEqual([withText]);
    expect([...errorCausesOf(withText, { includeNonErrors: true })]).toEqual([
      withText,
      "plain text",
    ]);

    const plainA: { code: string; cause?: unknown } = { code: "limit.budget" };
    const plainB: { code: string; cause?: unknown } = { code: "step.action", cause: plainA };
    plainA.cause = plainB;
    expect([...errorCausesOf(plainA, { anyObject: true })]).toEqual([plainA, plainB]);

    const nullProto = Object.create(null) as object;
    const withNullProto = new Error("outer", { cause: nullProto });
    expect(errorRecordOf(withNullProto).cause?.message).toBe("[unprintable]");
  });

  it("caps a hostile huge AggregateError.errors array without overflowing the stack", () => {
    const huge = Array.from({ length: 200_000 }, (_, i) => new Error(`e-${String(i)}`));
    const agg = new AggregateError(huge, "many");

    expect([...errorChainOf(agg, { includeErrors: true })]).toHaveLength(MAX_ERROR_WALK);
  });
});

describe("#1930 AC2: every cause-walking helper in core terminates on cycles and throwing getters", () => {
  it("all walkers stop on a cyclic counting getter within MAX_READS", () => {
    const cases: readonly { name: string; run: (error: Error) => unknown }[] = [
      { name: "isPause", run: isPause },
      { name: "isStop", run: isStop },
      { name: "deferredCauseOf", run: deferredCauseOf },
      { name: "errorNamesOf", run: errorNamesOf },
      { name: "errorOfClass", run: (e) => errorOfClass(e, ExecutionPausedError) },
      { name: "isWithdrawn", run: isWithdrawn },
      { name: "isExpiredPause", run: isExpiredPause },
      { name: "factOf", run: (e) => factOf(e, "spend") },
      { name: "failoverCausesOf", run: (e) => [...failoverCausesOf(e)] },
      { name: "remoteKindOf", run: remoteKindOf },
      { name: "isUnknownOutcome", run: isUnknownOutcome },
      { name: "refuserOf", run: refuserOf },
      { name: "rpcCodeOf", run: rpcCodeOf },
      { name: "errorRecordOf", run: errorRecordOf },
      { name: "chainOf", run: chainOf },
    ];
    for (const { name, run } of cases) {
      const { first, reads } = cyclicPair();
      expect(() => run(first), name).not.toThrow();
      expect(reads(), name).toBeLessThanOrEqual(MAX_READS);

      expect(() => run(throwingCauseError()), `${name} (throwing getter)`).not.toThrow();
    }
  });

  it("isPause and deferredCauseOf still find matches before the cycle", () => {
    const pause = deferredPause(new ExecutionPausedError(), new Error("root"));
    const outer = new Error("outer", { cause: pause });
    expect(isPause(outer)).toBe(true);
    expect(deferredCauseOf(outer)).toBeInstanceOf(Error);
  });

  it("errorNamesOf does not repeat a cycled name", () => {
    const self = new Error("self");
    self.cause = self;
    expect(errorNamesOf(self)).toBe("Error");
  });

  it("errorRecordOf of a cyclic error is structuredClone-safe and JSON-serialisable", () => {
    const { first } = cyclicPair();
    const record = errorRecordOf(first);
    expect(structuredClone(record)).toEqual(record);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });
});

class ReviewCardDto {
  @Text({ prompt: "card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

describe("#1930 review regressions (P1/P2)", () => {
  const CARD = "4111-1111-1111-1111";
  const hideCard = ownValuesHidden(
    { graph: { nodes: new Map(), dtos: new Map([["ReviewCardDto", ReviewCardDto]]) } },
    { cardNumber: CARD },
  );

  it("deep cause chain (65+) keeps stop, pause and fenced markers and beats shallower cancel", () => {
    const stop = new ExecutionStoppedError();
    const pause = new ExecutionPausedError();
    const fenced = new ExecutionError.Fenced({
      scopeKey: "s",
      tenantId: "t",
      leaseExecutionId: "l",
      token: 1,
    });
    const wrap = (leaf: Error, depth: number): Error => {
      let cur = leaf;
      for (let i = 0; i < depth; i += 1) cur = new Error(`w-${String(i)}`, { cause: cur });
      return cur;
    };

    expect(isStop(wrap(stop, 70))).toBe(true);
    expect(isPause(wrap(pause, 70))).toBe(true);
    expect(errorOfClass(wrap(fenced, 70), ExecutionError.Fenced)).toBe(fenced);
    const cancelOverStop = new ExecutionCancelledError({ cause: wrap(stop, 70) });
    expect(resolutionOfEnd({ cause: cancelOverStop })).toBe(PauseResolution.TreeEnded);
  });

  it("pushErrors does not waste quota on non-objects before a real Error", () => {
    const target = new Error("real-target");
    const agg = new AggregateError([...Array<unknown>(70).fill("skip"), target], "mixed");
    expect([...errorChainOf(agg, { includeErrors: true, limit: 64 })]).toContain(target);
  });

  it("PII quote tracking sees secrets 65 deep and at index 65 of AggregateError", () => {
    const secretDeep = new Error(`refused ${CARD}`);
    let deep: Error = secretDeep;
    for (let i = 0; i < 66; i += 1) deep = new Error("wrap", { cause: deep });
    rememberQuoted(deep, hideCard);
    expect(quotedValuesHidden(deep)(`x ${CARD}`)).toBe("x <card-number>");

    const secretAgg = new Error(`refused ${CARD}`);
    const agg = new AggregateError(
      [...Array.from({ length: 65 }, () => new Error("ok")), secretAgg],
      "all",
    );
    rememberQuoted(agg, hideCard);
    expect(quotedValuesHidden(agg)(`x ${CARD}`)).toBe("x <card-number>");

    const remembered = new Error(`remembered ${CARD}`);
    rememberQuoted(remembered, hideCard);
    const aggRemembered = new AggregateError(
      [...Array.from({ length: 65 }, () => new Error("ok")), remembered],
      "all",
    );
    expect(quotedValuesHidden(aggRemembered)(`x ${CARD}`)).toBe("x <card-number>");
  });

  it("PII quote tracking fails closed on throwing getters", () => {
    const badCause = new Error("refused");
    Object.defineProperty(badCause, "cause", {
      get() {
        throw new Error("cause boom");
      },
    });
    rememberQuoted(badCause, hideCard);
    expect(quotedValuesHidden(badCause)(`x ${CARD}`)).toBe(NOT_HIDDEN);

    const badErrors = new AggregateError([], "refused");
    Object.defineProperty(badErrors, "errors", {
      get() {
        throw new Error("errors boom");
      },
    });
    rememberQuoted(badErrors, hideCard);
    expect(quotedValuesHidden(badErrors)(`x ${CARD}`)).toBe(NOT_HIDDEN);

    const badItem: unknown[] = [];
    Object.defineProperty(badItem, 0, {
      get() {
        throw new Error("item boom");
      },
    });
    const aggBadItem = new AggregateError([], "refused");
    Object.defineProperty(aggBadItem, "errors", { value: badItem });
    rememberQuoted(aggBadItem, hideCard);
    expect(quotedValuesHidden(aggBadItem)(`x ${CARD}`)).toBe(NOT_HIDDEN);

    class BadMessage extends Error {
      override get message(): string {
        throw new Error("msg boom");
      }
    }
    const badMsg = new BadMessage();
    rememberQuoted(badMsg, hideCard);
    expect(quotedValuesHidden(badMsg)(`x ${CARD}`)).toBe("x <card-number>");
  });

  it("durableRecordAt rejects corrupt inner causes instead of returning a valid prefix", () => {
    const valid = { name: "Error", code: "e", lineage: ["e"], message: "outer" };
    expect(errorRecordFromDurable({ ...valid, cause: null })).toBeUndefined();
    expect(errorRecordFromDurable({ ...valid, cause: "corrupt" })).toBeUndefined();
    expect(errorRecordFromDurable({ ...valid, cause: { name: 1 } })).toBeUndefined();
  });

  it("new RecordedError terminates on a cyclic ErrorRecord", () => {
    const cyclic: {
      name: string;
      code: string;
      lineage: readonly string[];
      message: string;
      cause?: unknown;
    } = {
      name: "E",
      code: "e",
      lineage: ["e"],
      message: "loop",
    };
    cyclic.cause = cyclic;
    expect(() => new RecordedError(cyclic as never)).not.toThrow();
  });
});
