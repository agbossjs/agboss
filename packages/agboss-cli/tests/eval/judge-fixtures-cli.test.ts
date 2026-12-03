/**
 * #871: what `eval approve --judge --fixture` and `eval review --judge --list` guarantee: a draft can
 * never steer the terminal, and a fixtures approval signs nothing but fixtures.
 */
import { describe, expect, it } from "vitest";
import { readJudgeFixtures } from "@agboss/core/eval";
import { otherChangedParts, printable } from "../../src/eval/judge-fixtures-files.js";

// eslint-disable-next-line no-control-regex -- the point is to match control characters
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "u");

describe("what review prints of a draft", () => {
  it("never carries a control character: escape sequences, C1, line separators and NUL are `?`", () => {
    const hostile = [
      "ok",
      "\u001b[2J",
      "\u001b]0;pwned\u0007",
      "\u009b31m",
      "\u2028",
      "\u0000",
      "\u007f",
    ];

    expect(printable(hostile.join(" "))).not.toMatch(CONTROL);
    expect(printable("a plain note — é")).toBe("a plain note — é");
  });
});

describe("a fixture's id", () => {
  const line = (id: string) =>
    JSON.stringify({ id, kind: "mustPass", finish: "f", output: {}, task: "t" });

  it("is a plain word: a control character, a space or a slash is no fixture", () => {
    for (const id of ["a\u001b[31m", "a b", "a/b", "", "é"])
      expect(readJudgeFixtures(line(id)).kind).toBe("invalid");
    expect(readJudgeFixtures(line("must-pass_1.a")).kind).toBe("read");
  });
});

describe("a fixtures approval", () => {
  it("is blocked by any changed part of the judge other than its fixtures", () => {
    const before = { prompt: "p1", model: "m1", fixtures: "f1" };

    expect(otherChangedParts(before, { ...before, fixtures: "f2" })).toEqual([]);
    expect(otherChangedParts(before, { ...before, fixtures: "f2", prompt: "p2" })).toEqual([
      "prompt",
    ]);
    expect(otherChangedParts(before, { prompt: "p1", fixtures: "f2" })).toEqual(["model"]);
    expect(otherChangedParts({}, { fixtures: "f1" })).toEqual([]);
  });
});
