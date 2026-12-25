import { ExecutionError } from "../../src/core/error-families/run-errors.js";
/**
 * #890 AC3, at compile time: a static code is its literal (a switch on `error.code` narrows), and
 * the reasons of an unreconciled call and of an unstored result are closed sets of codes.
 */
import type {
  IdempotencyError,
  OutboundCallError,
} from "../../src/core/error-families/effect-errors.js";
import { describe, expectTypeOf, it } from "vitest";
import type {
  OutboundCallResultNotStoredReason,
  OutboundCallUnreconciledReason,
} from "../../src/app/outbound-call-types.js";

describe("#890 AC3: literal codes and closed reasons", () => {
  it("AC3: a static code is its literal, so a switch on error.code narrows", () => {
    // a family's variants carry their literal on the instance, not on a static
    expectTypeOf<
      IdempotencyError.KeyConflict["code"]
    >().toEqualTypeOf<"idempotency.key-conflict">();
    expectTypeOf<
      ExecutionError.ThreadIdsExhausted["code"]
    >().toEqualTypeOf<"execution.thread-ids-exhausted">();
    expectTypeOf<
      OutboundCallError.Unreconciled["code"]
    >().toEqualTypeOf<"outbound-call.unreconciled">();
    expectTypeOf<ExecutionError.Fenced["code"]>().toEqualTypeOf<"execution.lease-lost.fenced">();
  });

  it("AC3: an unreconciled call's and an unstored result's reason are closed sets of codes", () => {
    expectTypeOf<OutboundCallError.Unreconciled["reason"]>().toEqualTypeOf<
      | "reconcile.unknown"
      | "reconcile.threw"
      | "reconcile.no-verdict"
      | "key-retention.passed"
      | "earlier-attempt.unknown"
      | "attempt.unknown"
    >();
    expectTypeOf<OutboundCallUnreconciledReason>().toEqualTypeOf<
      OutboundCallError.Unreconciled["reason"]
    >();
    expectTypeOf<OutboundCallError.ResultNotStored["reason"]>().toEqualTypeOf<
      | "outbound-call.payload-too-large"
      | "outbound-call.unmasked"
      | "outbound-call.result-unstorable"
      | "outbound-call.settled-without-result"
    >();
    expectTypeOf<OutboundCallResultNotStoredReason>().toEqualTypeOf<
      OutboundCallError.ResultNotStored["reason"]
    >();
  });
});
