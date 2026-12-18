/**
 * #1624: what a refusal of the application is as the operator commands tell it — a call the caller got wrong is a
 * usage error (exit 2), a state the thread or the pause is in is a conflict (exit 4), and what the table does not know
 * passes as it is.
 */
import { describe, expect, it } from "vitest";
import { ErasureInProgressError, ExecutionError, PauseError, ValidationError } from "@agboss/core";
import { CliError } from "../../src/cli/errors.js";
import { AGBossError } from "@agboss/core";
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
    [made(ExecutionError.CompensationFailed), "conflict", "thread.cancel-failed"],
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
    const forced = new ExecutionError.UnknownThread({ message: "x" } as never);

    expect(operatorErrorOf(unknown)).toBe(unknown);
    expect(operatorErrorOf(forced)).not.toBe(forced);
    // a plain error that only carries a code of the table is not the application's
    const carrying = Object.assign(new Error("x"), { code: "pause.closed" });
    expect(operatorErrorOf(carrying)).toBe(carrying);
  });
});
