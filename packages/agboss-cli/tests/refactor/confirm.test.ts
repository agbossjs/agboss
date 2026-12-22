/** #1625 AC2 / AC3 — a command that edits source asks for `--dry-run` or `--yes`; it never guesses. */
import { describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/cli/context.js";
import { argumentsOf, dryRunOf } from "../../src/refactor/confirm.js";

const context = (
  values: CommandContext["values"],
  positionals: readonly string[] = [],
): CommandContext => ({ values, positionals }) as CommandContext;

describe("AC2/AC3: the confirmation of a refactor", () => {
  it("AC2: neither flag is usage.confirmation-required (exit 2); --dry-run is a dry run, --yes is not", () => {
    expect(() => dryRunOf(context({}), "rename")).toThrowError(
      expect.objectContaining({ kind: "usage", code: "usage.confirmation-required" }),
    );
    expect(() => dryRunOf(context({ yes: false, "dry-run": false }), "remove")).toThrowError(
      /remove needs --dry-run/,
    );
    expect(dryRunOf(context({ "dry-run": true }), "rename")).toBe(true);
    expect(dryRunOf(context({ yes: true }), "rename")).toBe(false);
    expect(dryRunOf(context({ yes: true, "dry-run": true }), "rename")).toBe(true);
  });

  it("AC2: too few arguments is usage.missing-argument; the arguments come back as given", () => {
    expect(() => argumentsOf(context({}, ["a"]), "rename", 2)).toThrowError(
      expect.objectContaining({ code: "usage.missing-argument" }),
    );
    expect(() => argumentsOf(context({}, []), "remove", 1)).toThrowError(
      /remove needs 1 argument\(s\)/,
    );
    expect(() => argumentsOf(context({}, ["a"]), "rename", 2)).toThrowError(
      /rename needs 2 argument\(s\)/,
    );
    expect(argumentsOf(context({}, ["a", "b"]), "rename", 2)).toEqual(["a", "b"]);
    expect(argumentsOf(context({}, ["a", "b", "c"]), "rename", 2)).toEqual(["a", "b", "c"]);
  });
});
