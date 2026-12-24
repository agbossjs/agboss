import { COMMANDS, commandName, type CommandSpec } from "./commands.js";
import type { CliIo, CommandContext, CommandOutcome, WarnPlace } from "./context.js";
import {
  AUDIT_DEGRADED,
  envelopeOf,
  envelopeText,
  failedEnvelope,
  type CallNotices,
} from "./envelope.js";
import { CliError, cliErrorOf, EXIT_CODES, usageError } from "./errors.js";
import { HANDLERS } from "./handlers.js";
import { debugTextOf, errorTextOf, lineTextOf, warnTextOf } from "./text-output.js";
import { closestName } from "./did-you-mean.js";
import { assertRemoteSafe } from "../operator/remote-options.js";
import { asksForHelp, parseCommand } from "./parse.js";
import { describeCommand, describeCommands, helpFor, usage } from "./usage.js";
import { printVersion, versionsAt } from "./version.js";

interface Call {
  readonly command: string;
  readonly json: boolean;
  readonly debug: boolean;
  /** `--quiet`: no progress or diagnostic line on stderr; the result and an error stay. */
  readonly quiet: boolean;
  readonly io: CliIo;
  readonly notices: CallNotices;
}

const unknownCommand = (given: string): CliError => {
  const closest = closestName(given, Object.keys(COMMANDS));
  return new CliError(
    "usage",
    "usage.unknown-command",
    `unknown command "${given}" — see agboss help${closest === undefined ? "" : `. Did you mean "${closest}"?`}`,
    closest === undefined ? {} : { hint: `use ${closest}`, details: { closest } },
  );
};

/** `agboss help [<command> [<subcommand>]] [--json]`, `agboss <command> [<subcommand>] --help`. */
function help(call: Call, topic: string | undefined, subtopic?: string): number {
  if (topic === undefined) {
    call.io.stdout.write(
      call.json
        ? envelopeText(
            envelopeOf("help", {
              result: { versions: versionsAt(call.io.cwd), commands: describeCommands() },
            }),
          )
        : usage(),
    );
    return 0;
  }
  const spec = COMMANDS[topic];
  if (spec === undefined) throw unknownCommand(topic);
  const sub = subtopic === undefined ? undefined : subcommandOf(topic, spec, subtopic);
  const [name, shown] = sub === undefined ? [topic, spec] : [`${topic} ${subtopic ?? ""}`, sub];
  const result = describeCommand(name, shown);
  call.io.stdout.write(
    call.json ? envelopeText(envelopeOf("help", { result })) : (helpFor(name) ?? usage()),
  );
  return 0;
}

/** A subcommand of a command made of them; unknown → a usage error naming the known ones. */
function subcommandOf(
  command: string,
  spec: CommandSpec | undefined,
  given: string,
): CommandSpec | undefined {
  if (spec?.subcommands === undefined) return undefined;
  const found = spec.subcommands[given];
  if (found !== undefined) return found;
  const names = Object.keys(spec.subcommands);
  const closest = closestName(given, names);
  throw new CliError(
    "usage",
    "usage.unknown-command",
    `unknown subcommand "${command} ${given}" — expected ${command} ${names.join(" | ")}${closest === undefined ? "" : `. Did you mean "${closest}"?`}; see agboss help ${command}`,
    closest === undefined ? {} : { hint: `use ${command} ${closest}`, details: { closest } },
  );
}

/**
 * A command made of subcommands (#396: `agboss eval run | show`): the first argument chooses one;
 * none → the command's help (its subcommands listed) and a usage error, exit 2.
 */
async function dispatchSubcommand(
  call: Call,
  spec: CommandSpec,
  rest: readonly string[],
): Promise<number> {
  const [given, ...after] = rest;
  if (given === undefined || given.startsWith("-")) {
    if (asksForHelp(rest)) return help(call, call.command);
    if (!call.json) call.io.stdout.write(helpFor(call.command) ?? usage());
    const known = Object.keys(spec.subcommands ?? {}).join(" | ");
    throw usageError(
      call.command,
      "usage.missing-argument",
      `expected agboss ${call.command} ${known}`,
    );
  }
  const sub = subcommandOf(call.command, spec, given);
  if (sub === undefined) throw unknownCommand(call.command);
  if (asksForHelp(after)) return help(call, call.command, given);
  const { values, positionals } = parseCommand(`${call.command} ${given}`, sub, after);
  return run(call, sub, values, [given, ...positionals]);
}

/** Loads the command's handler and runs it. */
async function run(
  call: Call,
  spec: CommandSpec,
  values: CommandContext["values"],
  positionals: readonly string[],
): Promise<number> {
  const load = HANDLERS[call.command];
  if (load === undefined) throw unknownCommand(call.command);
  const context = contextOf(call, values, positionals);
  // before the command says, asks or suggests anything: what it was given may hold a secret
  if (spec.options.some(({ name }) => name === "remote")) assertRemoteSafe(context);
  const handler = await load();
  return finish(call, await handler(context));
}

function contextOf(
  call: Call,
  values: CommandContext["values"],
  positionals: readonly string[],
): CommandContext {
  const human = call.json ? call.io.stderr : call.io.stdout;
  return {
    command: call.command,
    values,
    positionals,
    json: call.json,
    io: call.io,
    // under --json the human lines are on stderr: --quiet drops them, the envelope has everything
    say: (line: string) => {
      if (!(call.quiet && call.json)) human.write(`${lineTextOf(call.command, line)}\n`);
    },
    warn: (line: string, place?: WarnPlace) => {
      if (!call.quiet) call.io.stderr.write(warnTextOf(call.command, line, place));
    },
    // said once, and under --quiet too: it is no progress line but what became of the change
    auditDegraded: () => {
      if (!call.notices.auditDegraded) call.io.stderr.write(`warning: ${AUDIT_DEGRADED}\n`);
      call.notices.auditDegraded = true;
    },
  };
}

function finish(call: Call, outcome: CommandOutcome): number {
  if (call.json)
    call.io.stdout.write(envelopeText(envelopeOf(call.command, outcome, call.notices)));
  if (outcome.failure === undefined) return 0;
  call.io.stderr.write(errorTextOf(call.command, outcome.failure.message));
  return EXIT_CODES[outcome.failure.kind];
}

function fail(call: Call, thrown: unknown): number {
  const error = cliErrorOf(thrown);
  if (call.json)
    call.io.stdout.write(envelopeText(failedEnvelope(call.command, error, call.notices)));
  call.io.stderr.write(errorTextOf(call.command, error.message));
  if (call.debug) call.io.stderr.write(debugTextOf(thrown));
  return EXIT_CODES[error.kind];
}

async function dispatch(call: Call, rest: readonly string[]): Promise<number> {
  const spec = COMMANDS[call.command];
  if (spec === undefined) throw unknownCommand(call.command);
  if (call.command === "help") {
    const { positionals } = parseCommand("help", spec, rest);
    const [topic, subtopic] = positionals;
    return help(call, topic === undefined ? undefined : commandName(topic), subtopic);
  }
  if (spec.subcommands !== undefined) return dispatchSubcommand(call, spec, rest);
  if (asksForHelp(rest)) return help(call, call.command);
  const { values, positionals } = parseCommand(call.command, spec, rest);
  return run(call, spec, values, positionals);
}

/**
 * The `agboss` command line (#198): `argv` after `agboss` → an exit code. 0 ok · 1 internal · 2 usage ·
 * 3 language · 4 conflict · 5 quality · 6 compatibility · 7 project gate · 8 eval blocked · 9 outcome unknown ·
 * 10 unverified. Errors are one line on stderr (a stack only with `--debug`); with
 * `--json`, stdout carries one envelope and nothing else.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [given, ...rest] = argv;
  if (given === "--version" || given === "-v") return printVersion(io, argv.includes("--json"));
  const isHelp = given === undefined || given === "--help" || given === "-h";
  const call: Call = {
    command: isHelp ? "help" : commandName(given),
    json: argv.includes("--json"),
    debug: argv.includes("--debug"),
    quiet: argv.includes("--quiet"),
    io: { ...io, trustedEnv: io.trustedEnv ?? { ...io.env } },
    notices: { auditDegraded: false },
  };
  try {
    return await dispatch(call, isHelp ? argv.slice(1) : rest);
  } catch (error) {
    return fail(call, error);
  }
}
