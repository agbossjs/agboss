/** #1464 AC4: one exit-code table, so CI tells from the code alone which layer failed. */
import { describe, expect, expectTypeOf, it } from "vitest";
import { CliError, EXIT_CODES, type CliErrorKind } from "../../src/cli/errors.js";
import { EXIT } from "../../src/cli/command-spec.js";
import { agboss } from "./agboss.js";

describe("#1464: the unified exit codes 0–10", () => {
  it("each kind has its code, and no two share one", () => {
    expect(EXIT_CODES).toEqual({
      internal: 1,
      usage: 2,
      language: 3,
      conflict: 4,
      quality: 5,
      compatibility: 6,
      gate: 7,
      "eval-blocked": 8,
      "outcome-unknown": 9,
      unverified: 10,
    });
    expect(new Set(Object.values(EXIT_CODES)).size).toBe(Object.keys(EXIT_CODES).length);
  });

  it("a command's exit codes are the table's: every meaning once, no code twice", () => {
    const listed = Object.values(EXIT).map(({ code }) => code);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort((a, b) => a - b)).toEqual(
      [0, ...Object.values(EXIT_CODES)].sort((a, b) => a - b),
    );
    expect(EXIT.unverified.code).toBe(EXIT_CODES.unverified);
    expect(EXIT.outcomeUnknown.code).toBe(EXIT_CODES["outcome-unknown"]);
  });

  it("the kinds are a closed union; `project` is the language now", () => {
    expectTypeOf<CliErrorKind>().toEqualTypeOf<
      | "internal"
      | "usage"
      | "language"
      | "conflict"
      | "quality"
      | "compatibility"
      | "gate"
      | "eval-blocked"
      | "outcome-unknown"
      | "unverified"
    >();
    // @ts-expect-error "project" was 0.1.1's name of exit 3: the layer is called the language
    const old: CliErrorKind = "project";
    expect(old).toBe("project");
    expect(new CliError("eval-blocked", "eval.budget-exceeded", "stopped").kind).toBe(
      "eval-blocked",
    );
  });

  it("agboss help lists the table", async () => {
    const call = await agboss(["help"]);

    expect(call.stdout).toContain("3 language (agboss check)");
    expect(call.stdout).toContain("6 compatibility (agboss check --against)");
    expect(call.stdout).toContain("7 project gate (agboss gate check / gate run)");
    expect(call.stdout).toContain("8 eval blocked");
    expect(call.stdout).toContain("9 outcome unknown");
    expect(call.stdout).toContain("10 unverified (agboss deploy check");
  });
});
