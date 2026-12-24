/**
 * #1494 AC4: the schema of every command is complete and its examples are real. `CommandSpec` requires the
 * fields at the type level; here every leaf command and subcommand is walked: a description, examples (a
 * headless one with `--json`), the exit codes and the agent metadata, no help prose that names a flag the
 * command does not take — and every example line goes through `parseCommand`, so a stale or broken example
 * cannot be written.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { ALIASES, COMMANDS, COMMON_OPTIONS, commandName } from "../../src/cli/commands.js";
import type { CommandSpec, LeafCommandSpec } from "../../src/cli/command-spec.js";
import { EXIT_CODES } from "../../src/cli/errors.js";
import { parseCommand } from "../../src/cli/parse.js";
import type { EnvelopeError } from "../../src/cli/envelope.js";
import { optionsOf } from "../../src/cli/options.js";

/** Every command that runs, by its full name (`eval run`). */
function leaves(): readonly (readonly [string, LeafCommandSpec])[] {
  return Object.entries(COMMANDS).flatMap(([name, spec]): (readonly [string, LeafCommandSpec])[] =>
    spec.subcommands === undefined
      ? [[name, spec]]
      : Object.entries(spec.subcommands).map(([sub, leaf]) => [`${name} ${sub}`, leaf] as const),
  );
}

/** A command line as a shell splits it: words, "double" and 'single' quotes. */
function wordsOf(line: string): string[] {
  const words: string[] = [];
  for (const match of line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu))
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
  return words;
}

/** The spec and the arguments an example line addresses. */
function targetOf(line: string): { name: string; spec: CommandSpec; argv: readonly string[] } {
  const [program, first = "", ...rest] = wordsOf(line);
  expect(program, line).toBe("agboss");
  const name = commandName(first);
  const spec = COMMANDS[name];
  if (spec === undefined) throw new Error(`${line}: no command ${name}`);
  if (spec.subcommands === undefined) return { name, spec, argv: rest };
  const [sub = "", ...after] = rest;
  const leaf = spec.subcommands[sub];
  if (leaf === undefined) throw new Error(`${line}: no subcommand ${name} ${sub}`);
  return { name: `${name} ${sub}`, spec: leaf, argv: after };
}

const flagsIn = (text: string): string[] =>
  [...text.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/gu)].map((match) => match[1] ?? "");

describe("#1494: every command documents itself", () => {
  it("every command and subcommand has a category, a summary and a description", () => {
    for (const [name, spec] of Object.entries(COMMANDS)) {
      expect(spec.description.length, name).toBeGreaterThan(40);
      expect(spec.summary, name).not.toBe("");
      for (const [sub, leaf] of Object.entries(spec.subcommands ?? {})) {
        expect(leaf.category, `${name} ${sub}`).toBeTruthy();
        expect(leaf.description.length, `${name} ${sub}`).toBeGreaterThan(40);
      }
    }
  });

  it("every leaf has examples, exit codes from the one table (`EXIT_CODES`), and no duplicate exit code", () => {
    const table = new Set([0, ...Object.values(EXIT_CODES)]);
    for (const [name, leaf] of leaves()) {
      expect(leaf.examples.length, name).toBeGreaterThan(0);
      const codes = leaf.exitCodes.map((one) => one.code);
      expect(codes, name).toContain(0);
      expect(new Set(codes).size, name).toBe(codes.length);
      expect(
        codes.filter((code) => !table.has(code)),
        name,
      ).toEqual([]);
    }
  });

  it("a headless command has an example with --json: an agent can copy it", () => {
    for (const [name, leaf] of leaves())
      if (leaf.interactive === "headless")
        expect(
          leaf.examples.some((one) => wordsOf(one.command).includes("--json")),
          name,
        ).toBe(true);
  });

  it("a hardware-signing command is human-only and not headless", () => {
    const signing = leaves()
      .filter(([, leaf]) => leaf.humanOnly === true)
      .map(([name]) => name);

    expect(signing).toEqual([
      "eval approve",
      "eval deprecate",
      "signers init",
      "signers reset",
      "signers add",
      "signers retire",
      "signers revoke",
      "signers require-hardware",
      "holdout burn",
      "holdout rotate",
    ]);
    for (const [name, leaf] of leaves())
      if (leaf.humanOnly === true) expect(leaf.interactive, name).not.toBe("headless");
  });

  it("the help prose and the usage line name only flags the command takes", () => {
    for (const [name, leaf] of leaves()) {
      const known = new Set(optionsOf(leaf).map((option) => option.name));
      for (const flag of [...flagsIn(leaf.description), ...flagsIn(leaf.usage)])
        expect(known.has(flag), `${name} names --${flag}`).toBe(true);
    }
  });

  it("every option with choices has a default or help that names them, and a string type", () => {
    for (const [name, leaf] of leaves())
      for (const option of leaf.options.filter((one) => one.choices !== undefined)) {
        expect(option.type, `${name} --${option.name}`).toBe("string");
        for (const choice of option.choices ?? [])
          expect(
            option.help.includes(choice) || (option.value ?? "").includes(choice),
            `${name} --${option.name} ${choice}`,
          ).toBe(true);
      }
  });

  it("every example line parses through parseCommand", () => {
    for (const [name, leaf] of leaves())
      for (const example of leaf.examples) {
        const target = targetOf(example.command);
        expect(target.name, example.command).toBe(name);
        expect(
          () => parseCommand(target.name, target.spec, target.argv),
          example.command,
        ).not.toThrow();
      }
  });

  it("the common options and the aliases are the ones help describes", () => {
    expect(COMMON_OPTIONS.map((option) => option.name)).toEqual(["json", "quiet", "debug", "help"]);
    expect(ALIASES).toEqual({ c: "create", g: "generate" });
  });

  it("the type of a command refuses one that documents nothing (and one that has no examples)", () => {
    // @ts-expect-error a command needs a description, examples, layer, cost, network, mutates, interactive and exitCodes
    const bare: CommandSpec = {
      category: "Scaffolding",
      summary: "x",
      usage: "agboss x",
      options: [],
    };
    const base = {
      category: "Scaffolding",
      summary: "x",
      usage: "agboss x",
      options: [],
      description: "d",
      layer: "scaffold",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [{ code: 0, meaning: "ok" }],
    } as const;
    // @ts-expect-error examples are required, and at least one
    const none: CommandSpec = { ...base, examples: [] };

    expect(bare.summary).toBe(none.summary);
  });

  it("the envelope's error has the fields an agent reads", () => {
    const error: EnvelopeError = {
      code: "usage.human-touch-required",
      exitCode: 2,
      message: "m",
      hint: "h",
      nextCommand: "agboss eval approve --key k",
      humanActionRequired: true,
      explainCommand: "agboss explain usage.human-touch-required",
      details: {},
    };

    expectTypeOf(error.exitCode).toEqualTypeOf<number>();
    expectTypeOf(error.humanActionRequired).toEqualTypeOf<boolean | undefined>();
    expect(error.exitCode).toBe(2);
  });
});
