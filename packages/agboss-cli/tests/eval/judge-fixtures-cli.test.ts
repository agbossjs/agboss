/**
 * #871: what `eval approve --judge --fixture` and `eval review --judge --list` guarantee: a draft can
 * never steer the terminal, and a fixtures approval signs nothing but fixtures.
 */
import { describe, expect, it } from "vitest";
import { readJudgeFixtures } from "@agboss/core/eval";
import { judgeFixturesPartOf } from "@agboss/core/internal";
import {
  describeDraft,
  keptMatchesSigned,
  digestOfLines,
  otherChangedParts,
  printable,
} from "../../src/eval/judge-fixtures-files.js";

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

describe("what review prints of a draft", () => {
  it("never carries a control character: escape sequences, C1, format characters, line separators and NUL are shown as \\u{…}", () => {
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

  it("makes bidi overrides, zero-width and byte-order characters visible", () => {
    const hidden = "a\u202Eb\u2066c\u200Bd\uFEFFe\u061Cf\u200F";

    expect(printable(hidden)).not.toMatch(CONTROL);
    expect(printable(hidden)).toBe("a\\u{202e}b\\u{2066}c\\u{200b}d\\u{feff}e\\u{61c}f\\u{200f}");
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

describe("what the approver is shown of a draft before a key touch", () => {
  const hostile = "\u001b[2J\u009b31m";
  const line = JSON.stringify({
    id: "d1",
    kind: "mustPass",
    finish: "reply",
    output: { text: hostile },
    task: `start x: ${hostile}`,
    toolCalls: [{ tool: "t", input: { q: hostile } }],
    retrievals: [{ rag: "r", query: hostile, results: [], mode: "tool", agent: "a", turnIndex: 0 }],
    history: [{ start: hostile, finish: hostile }],
    tenant: { id: hostile },
    execution: { run: hostile },
    note: hostile,
  });

  it("is every field, in full, with no control character", () => {
    const read = readJudgeFixtures(line);
    if (read.kind !== "read") throw new Error("the fixture should read");
    const shown = describeDraft(read.fixtures[0] as never, line).join("\n");

    for (const name of [
      "kind",
      "finish",
      "task",
      "output",
      "toolCalls",
      "retrievals",
      "history",
      "tenant",
      "execution",
      "note",
    ])
      expect(shown).toContain(`${name}: `);
    expect(shown).toContain("start x: \\u{1b}[2J\\u{9b}31m");
    expect(shown).not.toContain("\u001b");
    expect(shown.replace(/\n/g, "")).not.toMatch(CONTROL);
  });

  it("binds to the draft bytes: any change to a line changes the digest", () => {
    expect(digestOfLines([line])).toBe(digestOfLines([line]));
    expect(digestOfLines([line])).not.toBe(digestOfLines([line.replace("mustPass", "mustFail")]));
    expect(digestOfLines([line, line])).not.toBe(digestOfLines([line]));
  });
});

describe("the fixtures kept by a fixtures approval", () => {
  const line = (id: string) =>
    JSON.stringify({ id, kind: "mustPass", finish: "f", output: {}, task: "t" });
  const text = `${line("a")}\n`;

  it("must be the ones the judge's signature covers", () => {
    expect(keptMatchesSigned(text, judgeFixturesPartOf(text))).toBe(true);
    expect(keptMatchesSigned(`${text}${line("b")}\n`, judgeFixturesPartOf(text))).toBe(false);
    expect(keptMatchesSigned(text.replace('"a"', '"z"'), judgeFixturesPartOf(text))).toBe(false);
  });

  it("with no file yet: nothing is kept and nothing was signed; fixtures appearing unsigned is refused", () => {
    expect(keptMatchesSigned("", undefined)).toBe(true);
    expect(keptMatchesSigned("", judgeFixturesPartOf(""))).toBe(true);
    expect(keptMatchesSigned("", judgeFixturesPartOf(text))).toBe(false);
    expect(keptMatchesSigned(text, undefined)).toBe(false);
  });
});
