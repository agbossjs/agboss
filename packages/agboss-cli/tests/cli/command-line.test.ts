/** #1626: a command line for a person or an agent is built from words, and a shell reads back exactly those words. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BacktraceMode } from "@agboss/core";
import { ProfileError, ProfileErrorReason } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { blank, commandLineOf, optionOf, type CommandPart } from "../../src/cli/command-line.js";
import { jsonText, printableLine } from "../../src/cli/printable.js";
import { debugTextOf, errorTextOf, lineTextOf, warnTextOf } from "../../src/cli/text-output.js";
import { NASTY, wordsOf, type Shell } from "./shell-words.js";

const SHELLS: readonly Shell[] = [
  ["sh"],
  ["bash"],
  ["zsh", "-f"],
  ["zsh", "-f", "-o", "rcquotes"],
  ["zsh", "-f", "-o", "magicequalsubst"],
];
/** A CI runner may have no zsh; the words themselves are asserted on every machine below. */
const isThere = ([file]: Shell): boolean => spawnSync(file, ["-c", ":"]).error === undefined;

/** Values a shell would read as something else: a path, an option, a job, a substitution, a pattern, a history event. */
const READ_OTHERWISE = [
  ...[
    "=ls",
    "=python3",
    "a=~",
    "~",
    "~root",
    "%1",
    "+x",
    "@(a)",
    "^a",
    "!!",
    "*",
    "?",
    "[a]",
    "{a,b}",
  ],
  ...["$(touch p1)", "`touch p2`", "x\ntouch p3\n", "'; touch p4 #", "\\'; touch p5 #", "$'\\x41'"],
  ...["-rf", "--yes", "'", "''", "", "a b", "é", "x\r", "<a", ">a", "a&b", "a|b", "#a", "a;b"],
];

describe("#1626 S2: a suggested command is the same words in every shell", () => {
  it.each(SHELLS.filter(isThere).map((shell) => [shell.join(" "), shell] as const))(
    "%s reads back each value, as an option's and as an id, and makes no file",
    (_name, shell) => {
      const cage = mkdtempSync(join(tmpdir(), "agboss-shell-words-"));
      const read = (part: CommandPart): readonly string[] =>
        wordsOf(commandLineOf("x", [part]), shell, cage).slice(1);
      for (const value of READ_OTHERWISE) {
        const [option = "", next] = read(["build", value]);
        expect(next ?? option.slice("--build=".length), value).toBe(value);
        expect(read(value).at(-1), value).toBe(value);
      }
      expect(readdirSync(cage)).toEqual([]);
    },
  );

  it("a word is written bare only when it is letters, digits and marks no shell reads", () => {
    expect(commandLineOf("x", ["run-1", "a/b.c:d,e_f"])).toBe("agboss x run-1 a/b.c:d,e_f");
    for (const value of ["=ls", "a=b", "%1", "+x", "@a", "~", "^a"])
      expect(commandLineOf("x", [value])).toBe(`agboss x '${value}'`);
  });
});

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

  it("another command keeps its line feeds, and an unknown command too", () => {
    expect(lineTextOf("eval", "\na\u001bb")).toBe("\na\\u{1b}b");
    expect(lineTextOf("no-such-command", "\na\u001bb")).toBe("\na\\u{1b}b");
  });

  it("a note in the middle of a stream is one dim line of its own, whatever it names", () => {
    expect(stripVTControlCharacters(warnTextOf("run", "tool a\u009b1m\nb", "mid-text"))).toBe(
      "\ntool a\\u{9b}1m\\u{a}b\n",
    );
    expect(warnTextOf("run", "plain a\nb")).toBe("plain a\\u{a}b\n");
  });

  it("debug output prints a full backtrace for an AGBossError and inspects anything else", () => {
    const error = new ProfileError({ reason: ProfileErrorReason.Unknown, message: "bad config" });
    expect(debugTextOf(error)).toBe(`${error.format({ backtrace: BacktraceMode.Full })}\n`);
    expect(debugTextOf(error)).not.toBe(`${error.format({})}\n`);
    expect(debugTextOf("boom\u001b")).toBe("'boom\\x1B'\n");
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
