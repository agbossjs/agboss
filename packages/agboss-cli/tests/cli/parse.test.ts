import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";
import type { CliIo, CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { parseCommand } from "../../src/cli/parse.js";

const RUN = COMMANDS.run ?? { summary: "", usage: "", options: [] };
const io: CliIo = { stdout: process.stdout, stderr: process.stderr, env: {}, cwd: process.cwd() };

const runContext = (argv: readonly string[]): CommandContext => ({
  command: "run",
  ...parseCommand("run", RUN, argv),
  json: false,
  io,
  say: () => undefined,
  warn: () => undefined,
});

describe('#268: agboss run --start <name> "task" | --input <json>', () => {
  it("parses the start, the input and the task's words", () => {
    const context = runContext(["--start", "chat-workflow-start", "find", "jobs"]);

    expect(context.values.start).toBe("chat-workflow-start");
    expect(context.positionals).toEqual(["find", "jobs"]);
    expect(runContext(["--input", '{"text":"hi"}']).values.input).toBe('{"text":"hi"}');
    expect(runContext(["--input-file", "input.json"]).values["input-file"]).toBe("input.json");
  });

  it("an option missing its value is a usage error naming it", () => {
    expect(() => parseCommand("run", RUN, ["--start"])).toThrow(
      new CliError(
        "usage",
        "usage.option-value",
        "option --start needs a value — see agboss help run",
      ),
    );
  });

  it("AC1: --workflow is gone — an unknown option", () => {
    expect(() => parseCommand("run", RUN, ["--workflow", "src/a.workflow.ts"])).toThrow(
      new CliError(
        "usage",
        "usage.unknown-option",
        "unknown option --workflow — see agboss help run",
      ),
    );
  });
});

describe("#864: an option with an optional value (--save-baseline [<file.json>])", () => {
  const EVAL = COMMANDS.eval?.subcommands?.run ?? { summary: "", usage: "", options: [] };

  it("holds the file when one follows, the empty text when none does", () => {
    expect(
      parseCommand("eval run", EVAL, ["--save-baseline", "b.json"]).values["save-baseline"],
    ).toBe("b.json");
    expect(parseCommand("eval run", EVAL, ["--save-baseline"]).values["save-baseline"]).toBe("");
    const before = parseCommand("eval run", EVAL, ["--save-baseline", "--no-baseline"]).values;
    expect(before["save-baseline"]).toBe("");
    expect(before["no-baseline"]).toBe(true);
    expect(parseCommand("eval run", EVAL, []).values["save-baseline"]).toBeUndefined();
  });
});

describe("#1464: --against is a repeatable string option (multiple: true)", () => {
  const CHECK = COMMANDS.check ?? { summary: "", usage: "", options: [] };

  it("collects each value in order; none given is no list at all", () => {
    expect(
      parseCommand("check", CHECK, ["--against", "a.json", "--against", "dir/"]).values,
    ).toEqual({
      against: ["a.json", "dir/"],
    });
    expect(parseCommand("check", CHECK, []).values.against).toBeUndefined();
  });

  it("a path after the value is a stray argument, never a second snapshot", () => {
    expect(() => parseCommand("check", CHECK, ["--against", "a.json", "dir/"])).toThrow(
      new CliError(
        "usage",
        "usage.unexpected-argument",
        'unexpected argument "dir/" — see agboss help check',
      ),
    );
  });
});
