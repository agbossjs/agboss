/**
 * #1843: a directive with `--unpause` that is recorded, and a step it woke that fails: the error came after the change, so
 * `agboss steer` does not tell it as a refusal of the directive; the same error before the change is one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionError, ValidationError } from "@agboss/core";
import { duringChange } from "../../../agboss/src/core/made-change.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

let thrown: Error = new Error("not set");
const close = vi.fn(() => Promise.resolve());

vi.mock("../../src/operator/control-app.js", () => ({
  openControlApp: () => Promise.resolve({ steer: () => Promise.reject(thrown), close }),
}));

const { handle: steer } = await import("../../src/steer.js");

const steered = (error: Error): Promise<unknown> => {
  thrown = error;
  const context = asFixture<CommandContext>({
    command: "steer",
    values: { actor: "ops", unpause: true },
    positionals: ["t-1", "go on"],
    json: false,
    io: { stdinIsTTY: false, env: {} },
    say: () => undefined,
    warn: () => undefined,
  });
  return steer(context).then(
    () => undefined,
    (caught: unknown) => caught,
  );
};

afterEach(() => {
  close.mockClear();
});

describe("agboss steer: a refusal, and an error that came after the directive", () => {
  it.each([
    ["usage.option-value", () => new ValidationError.DtoInvalid({ dto: "D", issues: [] })],
    ["steer.refused", () => new ExecutionError.AlreadyTerminal({ message: "ended" })],
  ])("%s before the change, the error itself after it", async (code, made) => {
    expect(await steered(made())).toMatchObject({ code });

    const late = duringChange(made());
    expect(await steered(late)).toBe(late);
    expect(close).toHaveBeenCalledTimes(2);
  });
});
