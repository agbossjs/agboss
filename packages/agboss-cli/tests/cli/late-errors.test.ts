/**
 * #1843: an operator command whose change is made, and a step it woke that fails — and whose undo may fail too. The answer is
 * recorded, the thread unpaused: the error is no refusal, and nobody asked for a cancel. Only `threads cancel` tells a failed
 * undo as `thread.cancel-failed`.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError, OutboundCallError } from "@agboss/core";
import { duringChange } from "../../../agboss/src/core/made-change.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";

let thrown: Error = new Error("not set");
const failing = () => Promise.reject(thrown);

vi.mock("../../src/operator/local-surface.js", () => ({
  openLocalOperatorSurface: () =>
    Promise.resolve({
      mode: "local",
      answerPause: failing,
      unpauseThread: failing,
      cancelThread: failing,
      close: () => Promise.resolve(),
    }),
}));

const { handle: pauses } = await import("../../src/pauses.js");
const { handle: threads } = await import("../../src/threads.js");

const undoFailed = (): Error =>
  duringChange(new ExecutionError.CompensationFailed({ message: "an undo failed", failures: [] }));
const callFailed = (): Error =>
  duringChange(
    new OutboundCallError.InFlight({
      ...{ message: "in flight", call: "charge" },
      ...{ target: "bank", operation: "transfer" },
    }),
  );

const failureOf = (
  handle: typeof pauses,
  positionals: readonly string[],
  values: OptionValues,
  error: Error,
): Promise<unknown> => {
  thrown = error;
  const context = asFixture<CommandContext>({
    command: positionals[0] ?? "",
    values,
    positionals,
    json: false,
    io: { stdinIsTTY: false, env: {} },
    say: () => undefined,
    warn: () => undefined,
  });
  return Promise.resolve(handle(context)).then(
    () => undefined,
    (caught: unknown) => caught,
  );
};

describe("an error of a step that the command's change woke", () => {
  it.each([
    ["the undo failed too", undoFailed],
    ["its outbound call is in flight", callFailed],
  ])("pauses answer, threads unpause: %s — no refusal, the error itself", async (_what, made) => {
    const answered = made();
    expect(await failureOf(pauses, ["answer", "p-1"], { reply: "ok" }, answered)).toBe(answered);
    const unpaused = made();
    expect(await failureOf(threads, ["unpause", "t-1"], {}, unpaused)).toBe(unpaused);
  });

  it("threads cancel: an undo that failed is thread.cancel-failed", async () => {
    const cancelled = await failureOf(threads, ["cancel", "t-1"], { yes: true }, undoFailed());
    expect(cancelled).toMatchObject({ kind: "conflict", code: "thread.cancel-failed" });
  });
});
