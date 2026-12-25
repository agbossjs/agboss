/**
 * #1624: what a refusal of the application is as the operator commands tell it — a call the caller got wrong is a
 * usage error (exit 2), a state the thread or the pause is in is a conflict (exit 4), and what the table does not know
 * passes as it is.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureInProgressError,
  ExecutionError,
  OutboundCallError,
  PauseError,
  ValidationError,
} from "@agboss/core";
import { CliError, cliErrorOf } from "../../src/cli/errors.js";
import { AGBossError } from "@agboss/core";
import { duringChange } from "../../../agboss/src/core/made-change.js";
import { mapRunError } from "../../src/cli/run-context.js";
import { operatorErrorOf } from "../../src/operator/refusals.js";

const message = "it went wrong";

/** An error of the application's family, as it throws it: the facts a variant asks for are not these tests' concern. */
const made = (variant: unknown): Error =>
  new (variant as new (options: object) => Error)({
    message,
    dto: "X",
    issues: [],
    rule: "length",
  });

describe("operatorErrorOf", () => {
  it.each([
    [made(ValidationError.DtoInvalid), "usage", "usage.option-value"],
    [made(ExecutionError.InvalidThreadId), "usage", "usage.option-value"],
    [made(ExecutionError.UnknownThread), "usage", "thread.unknown"],
    [made(ExecutionError.ThreadOwnerMismatch), "usage", "thread.permission-denied"],
    [made(PauseError.UnknownPause), "usage", "run.pause-unknown"],
    [made(PauseError.PermissionDenied), "usage", "run.pause-permission-denied"],
    [made(PauseError.IncompatibleTarget), "usage", "pause.target-incompatible"],
    [made(PauseError.InvalidTimeout), "usage", "usage.option-value"],
    [made(PauseError.Closed), "conflict", "pause.closed"],
    [made(PauseError.EscalationLimitExceeded), "conflict", "pause.escalation-limit-exceeded"],
    [made(PauseError.WrongRespondent), "usage", "run.pause-permission-denied"],
    [made(ValidationError.TenantRequired), "usage", "run.tenant-required"],
    [made(ExecutionError.Held), "conflict", "execution.held"],
    [made(ExecutionError.ExternallyPaused), "conflict", "pause.externally-paused"],
    [made(ErasureInProgressError), "conflict", "erasure.in-progress"],
    [made(ExecutionError.Erased), "conflict", "thread.refused"],
    [made(PauseError.UpdateContended), "conflict", "pause.update-contended"],
    [made(PauseError.NotPaused), "conflict", "pause.not-paused"],
    [made(ExecutionError.AlreadyTerminal), "conflict", "thread.already-terminal"],
  ] as const)("%# is %s %s", (error, kind, code) => {
    const mapped = operatorErrorOf(error);

    expect(mapped).toBeInstanceOf(CliError);
    expect(mapped).toMatchObject({ kind, code });
    expect((mapped as CliError).message.length).toBeGreaterThan(0);
  });

  it("an error that ended the thread is thread.refused for a stop, the thread's own code otherwise", () => {
    const ended = made(ExecutionError.AlreadyTerminal);

    expect(operatorErrorOf(ended, "stop")).toMatchObject({
      kind: "conflict",
      code: "thread.refused",
    });
    expect(operatorErrorOf(ended)).toMatchObject({ code: "thread.already-terminal" });
    expect(operatorErrorOf(made(ExecutionError.Held), "stop")).toMatchObject({
      code: "thread.refused",
    });
    expect(operatorErrorOf(made(ErasureInProgressError), "stop")).toMatchObject({
      code: "thread.refused",
    });
    // the usage errors are no refusal of the thread's state
    expect(operatorErrorOf(made(ExecutionError.UnknownThread), "stop")).toMatchObject({
      code: "thread.unknown",
    });
  });

  it("a CliError and an error that is not the application's pass as they are", () => {
    const cli = new CliError("usage", "usage.option-value", message);
    const plain = new Error(message);

    expect(operatorErrorOf(cli)).toBe(cli);
    expect(operatorErrorOf(plain)).toBe(plain);
    expect(operatorErrorOf("text")).toBe("text");
  });
});

describe("the refusals of an outbound call's settlement (#1843)", () => {
  const REFUSED = [
    [made(OutboundCallError.NotFound), "usage", "outbound-call.unknown"],
    [made(OutboundCallError.NotPending), "conflict", "outbound-call.not-pending"],
    [made(OutboundCallError.InFlight), "conflict", "outbound-call.in-flight"],
    [made(OutboundCallError.PayloadTooLarge), "usage", "usage.option-value"],
  ] as const;

  it.each(REFUSED)("%# is %s %s for settle-outbound", (error, kind, code) => {
    expect(operatorErrorOf(error, "settle")).toBeInstanceOf(CliError);
    expect(operatorErrorOf(error, "settle")).toMatchObject({ kind, code });
  });

  it("a call that has ended may have been ended by the same operator: the hint says where that is seen", () => {
    expect(operatorErrorOf(made(OutboundCallError.NotPending), "settle")).toMatchObject({
      advice: {
        hint: "if you sent this before, the settlement may be your own: agboss executions audit <executionId> shows when the call was settled and as what, agboss executions outbound <executionId> how it ended",
      },
    });
  });

  it("that the settlement may be one's own is said in the message: a terminal shows no hint", () => {
    const error = operatorErrorOf(made(OutboundCallError.NotPending), "settle") as CliError;
    expect(error.message).toBe(
      `${message} — if you sent this before, the settlement may be your own`,
    );
  });

  it.each(REFUSED)("%# passes as it is from any other command: a step threw it", (error) => {
    expect(operatorErrorOf(error)).toBe(error);
  });

  it("every other error of a settlement is any operator command's", () => {
    expect(operatorErrorOf(made(ValidationError.TenantRequired), "settle")).toMatchObject({
      code: "run.tenant-required",
    });
    const plain = new Error(message);
    expect(operatorErrorOf(plain, "settle")).toBe(plain);
  });
});

describe("an error that came after the change it is part of had begun", () => {
  const late = (variant: unknown): Error => duringChange(made(variant));

  it.each([ValidationError.DtoInvalid, PauseError.Closed, ExecutionError.Held])(
    "%# is no refusal: it passes as it is",
    (variant) => {
      const error = late(variant);
      expect(operatorErrorOf(error)).toBe(error);
      expect(operatorErrorOf(error, "stop")).toBe(error);
      expect(operatorErrorOf(error, "settle")).toBe(error);
      expect(mapRunError(error, true)).toBe(error);
    },
  );

  it("a late error of a settlement's own code is none either", () => {
    const error = late(OutboundCallError.NotPending);
    expect(operatorErrorOf(error, "settle")).toBe(error);
  });

  it("an undo that failed is thread.cancel-failed for a cancel alone, however late it comes", () => {
    for (const error of [
      made(ExecutionError.CompensationFailed),
      late(ExecutionError.CompensationFailed),
    ]) {
      expect(operatorErrorOf(error, "cancel")).toMatchObject({
        kind: "conflict",
        code: "thread.cancel-failed",
      });
      expect(operatorErrorOf(error)).toBe(error);
      expect(operatorErrorOf(error, "stop")).toBe(error);
    }
    const other = late(ExecutionError.AlreadyTerminal);
    expect(operatorErrorOf(other, "cancel")).toBe(other);
  });

  it("the CLI tells that the change may have been made and how to look; a refusal says no such thing", () => {
    const told = cliErrorOf(late(ExecutionError.CompensationFailed));
    expect(told).toMatchObject({
      kind: "internal",
      message: `${message} — the change you asked for may have been made`,
    });
    expect(told.advice.hint).toBe(
      "read the state before you ask again: agboss threads history <threadId>, agboss pauses list, agboss schedules list",
    );
    expect(cliErrorOf(duringChange(new Error("plain"))).message).toBe(
      "plain — the change you asked for may have been made",
    );
    expect(cliErrorOf(made(PauseError.Closed))).toMatchObject({ message, advice: {} });
  });
});

describe("operatorErrorOf: the words", () => {
  const withMessage = (variant: unknown, text: string): Error =>
    new (variant as new (options: object) => Error)({
      message: text,
      dto: "X",
      issues: [],
      rule: "length",
    });

  it("a usage refusal says the application's words and where to look; advice only where it has some", () => {
    const unknown = operatorErrorOf(
      withMessage(ExecutionError.UnknownThread, "no thread"),
    ) as CliError;
    const owner = operatorErrorOf(
      withMessage(ExecutionError.ThreadOwnerMismatch, "owned"),
    ) as CliError;
    const tenant = operatorErrorOf(
      withMessage(ValidationError.TenantRequired, "needs one"),
    ) as CliError;
    const pauseUnknown = operatorErrorOf(
      withMessage(PauseError.UnknownPause, "no pause"),
    ) as CliError;
    const plain = operatorErrorOf(withMessage(PauseError.IncompatibleTarget, "wrong")) as CliError;

    expect(unknown.message).toBe("no thread — see agboss help operator");
    expect(unknown.advice).toEqual({ hint: "check the thread id and --tenant" });
    expect(owner.advice).toEqual({
      hint: "pass --owner <ownerId>, or --any-owner with --actor <id> as an audited operator",
    });
    expect(tenant.advice).toEqual({ hint: "pass --tenant <id>" });
    expect(pauseUnknown.advice).toEqual({ hint: "check the pause id and --tenant" });
    expect(plain.message).toBe("wrong — see agboss help operator");
    expect(plain.advice).toEqual({});
  });

  it("a conflict says the application's words as they are, with no advice", () => {
    const closed = operatorErrorOf(withMessage(PauseError.Closed, "closed")) as CliError;

    expect(closed.message).toBe("closed");
    expect(closed.kind).toBe("conflict");
    expect(closed.advice).toEqual({});
    expect(
      (operatorErrorOf(withMessage(ExecutionError.Held, "held"), "stop") as CliError).message,
    ).toBe("held");
  });
});

describe("operatorErrorOf: what passes as it is", () => {
  it("an error of the application the table does not know, and the base error, pass untouched", () => {
    const unknown = new AGBossError("something else");
    const forced = new ExecutionError.UnknownThread({ message: "x" });

    expect(operatorErrorOf(unknown)).toBe(unknown);
    expect(operatorErrorOf(forced)).not.toBe(forced);
    // a plain error that only carries a code of the table is not the application's
    const carrying = Object.assign(new Error("x"), { code: "pause.closed" });
    expect(operatorErrorOf(carrying)).toBe(carrying);
  });
});
