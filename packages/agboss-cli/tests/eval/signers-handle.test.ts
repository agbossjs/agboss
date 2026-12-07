/**
 * #1467: `agboss signers <subcommand>` hands the call to the command of that name and to no other, and says which there are for a
 * name no command has — a name of Object's own included, which no table of commands holds.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  reset: vi.fn(),
  pin: vi.fn(),
  add: vi.fn(),
  list: vi.fn(),
  requireHardware: vi.fn(),
  retire: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("../../src/eval/signers-init.js", () => ({
  signersInitCommand: mocks.init,
  signersResetCommand: mocks.reset,
}));
vi.mock("../../src/eval/signers-pin.js", () => ({ signersPinCommand: mocks.pin }));
vi.mock("../../src/eval/signers-cli.js", () => ({
  signersAddCommand: mocks.add,
  signersListCommand: mocks.list,
  signersRequireHardwareCommand: mocks.requireHardware,
  signersRetireCommand: mocks.retire,
  signersRevokeCommand: mocks.revoke,
}));

const { handle } = await import("../../src/eval/signers-handle.js");

const contextOf = (...positionals: string[]) =>
  asFixture<CommandContext>({ positionals, values: {}, io: {} });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue({ result: "ran" });
});

describe("agboss signers", () => {
  it.each([
    ["init", "init"],
    ["reset", "reset"],
    ["add", "add"],
    ["retire", "retire"],
    ["revoke", "revoke"],
    ["require-hardware", "requireHardware"],
    ["list", "list"],
    ["pin", "pin"],
  ] as const)(
    "%s runs its own command, with the call as it is, and no other",
    async (name, key) => {
      const context = contextOf(name, "more");

      expect(await handle(context)).toEqual({ result: "ran" });

      for (const [other, mock] of Object.entries(mocks))
        if (other === key) expect(mock).toHaveBeenCalledExactlyOnceWith(context);
        else expect(mock, other).not.toHaveBeenCalled();
    },
  );

  it.each([[[]], [["frobnicate"]], [["constructor"]], [["toString"]], [["__proto__"]], [[""]]])(
    "says which there are for %j",
    async (positionals) => {
      await expect(handle(contextOf(...positionals))).rejects.toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message:
          "expected agboss signers init | reset | add | retire | revoke | require-hardware | list | pin — see agboss help signers",
      });
      for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
    },
  );
});
