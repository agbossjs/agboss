/** #1626: a command line for a person or an agent is built from words, and a shell reads back exactly those words. */
import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { blank, commandLineOf, optionOf } from "../../src/cli/command-line.js";
import { jsonText, printableLine } from "../../src/cli/printable.js";
import { errorTextOf, lineTextOf, warnTextOf } from "../../src/cli/text-output.js";
import { NASTY, wordsOf } from "./shell-words.js";

describe("#1626 commandLineOf", () => {
  it("a value is one word whatever is in it, in an option, in a list and as an id", () => {
    const line = commandLineOf("holds lift", [
      NASTY,
      ["build", NASTY],
      ["rename", ["a b", "`id`"]],
      ["dry-run", true],
    ]);

    expect(wordsOf(line)).toEqual([
      "holds",
      "lift",
      NASTY,
      "--build",
      NASTY,
      "--rename",
      "a b",
      "--rename",
      "`id`",
      "--dry-run",
    ]);
  });

  it("a value that begins with a dash is never an option: --name=value, an id after --", () => {
    expect(commandLineOf("threads stop", ["-x", ["tenant", "--yes"], ["dry-run", true]])).toBe(
      "agboss threads stop --tenant=--yes --dry-run -- -x",
    );
    expect(optionOf("confirm", "thread:a/b c")).toBe("--confirm 'thread:a/b c'");
  });

  it("an empty value stays a word; an absent one and a false flag are left out; a blank is written as it is", () => {
    expect(
      commandLineOf("eval approve", [
        ["suite", ""],
        ["item", undefined],
        ["yes", false],
        ["key", blank("<your key>")],
        blank('"<task>"'),
      ]),
    ).toBe("agboss eval approve --suite '' --key <your key> \"<task>\"");
    expect(commandLineOf("check")).toBe("agboss check");
  });

  it("the shell runs nothing of a value", () => {
    const said = execFileSync(
      "/bin/sh",
      ["-c", `agboss() { :; }; ${commandLineOf("x", ["$(echo ran >&2)"])}`],
      {
        stdio: "pipe",
        encoding: "utf8",
      },
    );
    expect(said).toBe("");
  });
});

describe("#1626 text and JSON on a terminal", () => {
  const HOSTILE = "a\u001b[2J\u009b1m\u202e\u2028\u{e0001}\nheld: 0\tb";

  it("an operator command's line shows a control, a format character and a line feed; the tab stays", () => {
    const shown = "a\\u{1b}[2J\\u{9b}1m\\u{202e}\\u{2028}\\u{e0001}\\u{a}held: 0\tb";
    expect(printableLine(HOSTILE)).toBe(shown);
    expect(lineTextOf("holds", HOSTILE)).toBe(shown);
  });

  it("another command keeps its line feeds", () => {
    expect(lineTextOf("eval", "\na\u001bb")).toBe("\na\\u{1b}b");
  });

  it("a note in the middle of a stream is one dim line of its own, whatever it names", () => {
    expect(stripVTControlCharacters(warnTextOf("run", "tool a\u009b1m\nb", "mid-text"))).toBe(
      "\ntool a\\u{9b}1m\\u{a}b\n",
    );
  });

  it("an error is one line, for every command", () => {
    expect(errorTextOf("run", "no build \u001b]0;x\u0007\n  second")).toBe(
      "agboss run: no build \\u{1b}]0;x\\u{7} second\n",
    );
  });

  it("jsonText writes ASCII escapes and parses to the same value", () => {
    const text = jsonText({ [HOSTILE]: [HOSTILE] }, 2);
    expect(text).not.toMatch(/[^\P{Cc}\n]|[\p{Cf}\u2028\u2029]/u);
    expect(text).toContain("\\udb40\\udc01");
    expect(text.split("\n")).toHaveLength(5);
    expect(JSON.parse(text)).toEqual({ [HOSTILE]: [HOSTILE] });
  });
});
