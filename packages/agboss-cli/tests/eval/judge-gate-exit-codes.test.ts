/** #871 decision 96: fixtures nobody approved are the project gate's layer (exit 7); an unreliable judge blocks the eval (exit 8). */
import { describe, expect, it } from "vitest";
import { EXIT_CODES } from "../../src/cli/errors.js";
import { unapprovedFixturesError } from "../../src/eval/judge-gate-errors.js";

describe("the Judge Gate's exit codes", () => {
  it("unapproved fixtures: code judge.unapproved-fixtures, exit 7 — one code, one layer, one exit code", () => {
    const error = unapprovedFixturesError([{ message: "judge a: 2 of 10 mustPass fixtures" }]);

    expect(error.code).toBe("judge.unapproved-fixtures");
    expect(EXIT_CODES[error.kind]).toBe(7);
    expect(error.message).toContain("[judge.unapproved-fixtures] judge a: 2 of 10 mustPass");
  });
});
