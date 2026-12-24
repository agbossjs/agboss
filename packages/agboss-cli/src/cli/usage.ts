import { COMMANDS, COMMON_OPTIONS, type CommandSpec, type OptionSpec } from "./commands.js";
import type { TopCategory } from "./command-spec.js";
import { detailedHelp, groupHelp } from "./help-page.js";

export { COMMANDS } from "./commands.js";

const pad = (text: string, width: number): string => text.padEnd(width);

/** The groups of `agboss help`, in the order it lists them. */
const TOP_CATEGORIES: readonly TopCategory[] = [
  "Scaffolding",
  "Language & Verification",
  "Testing & Eval",
  "Trust & Governance",
  "Runtime & Operations",
];

/** `agboss help`: every operation, by group. */
export function usage(): string {
  const groups = TOP_CATEGORIES.map((category) => {
    const lines = Object.entries(COMMANDS)
      .filter(([, command]) => command.category === category)
      .map(([name, command]) => `  ${pad(name, 11)} ${command.summary}`);
    return `${category}\n${lines.join("\n")}`;
  });
  return `AGBoss — typed agent workflows on LangGraph

Usage: agboss <command> [options]

${groups.join("\n\n")}

The application is set once in package.json — "agboss": { "application": "src/<name>.application.ts" } —
or given with --application <path>. chat and run run one
workflow, chosen by its start: --start <full name> (optional when the application has one start);
eval run runs an eval suite (--suite <full name>, eval-suites/*.eval-suite.ts); eval show <run.json>
shows a run it saved, --html as one self-contained page.
Every command takes --json (one JSON envelope on stdout), --quiet (no progress lines on stderr),
--debug (stack traces) and --help.
agboss help <command> — its options and examples; agboss help <domain> — the verbs of eval, gate, …
by group; agboss help --json — every command, for a machine, in one offline call.

Exit codes: 0 ok · 1 internal error · 2 usage · 3 language (agboss check) · 4 conflict (already exists) ·
5 quality (eval run: a case regressed against its baseline) ·
6 compatibility (agboss check --against) · 7 project gate (agboss gate check / gate run) ·
8 eval blocked (a judge, a budget, a holdout or a simulator stopped it) ·
9 outcome unknown (a change sent with --remote whose answer was lost: read the state first) ·
10 unverified (agboss deploy check: no rule broken, something not established).

Environment:
  AGBOSS_NO_STAR=1   hide the closing "Star us on GitHub" line on stderr; it is also
                           hidden when stderr is not a terminal, CI is set, or with --json / --quiet.
`;
}

/** A command by its name, `eval run` for a subcommand; undefined when there is none. */
function commandSpecOf(name: string): CommandSpec | undefined {
  const [command = "", sub] = name.split(" ");
  const spec = COMMANDS[command];
  return sub === undefined ? spec : spec?.subcommands?.[sub];
}

/** `agboss help <command>` (or `<command> <subcommand>`); undefined for an unknown command. */
export function helpFor(name: string): string | undefined {
  const command = commandSpecOf(name);
  if (command === undefined) return undefined;
  return command.subcommands === undefined
    ? detailedHelp(name, command, COMMON_OPTIONS)
    : groupHelp(name, command, COMMON_OPTIONS);
}

/** One option as a machine reads it. */
const optionDescription = (option: OptionSpec) => ({
  flag: `--${option.name}`,
  type: option.type,
  ...(option.short === undefined ? {} : { short: `-${option.short}` }),
  ...(option.value === undefined ? {} : { value: option.value }),
  required: option.required === true,
  repeatable: option.multiple === true,
  ...(option.choices === undefined ? {} : { choices: option.choices }),
  ...(option.default === undefined ? {} : { default: option.default }),
  description: option.help,
});

/** The fields every command carries, as a machine reads them (#1494). */
const documentation = (command: CommandSpec) => ({
  category: command.category,
  description: command.description,
  ...(command.subcommands === undefined
    ? {
        examples: command.examples,
        layer: command.layer,
        cost: command.cost,
        network: command.network,
        mutates: command.mutates,
        interactive: command.interactive,
        humanOnly: command.humanOnly === true,
        exitCodes: command.exitCodes,
        environmentVariables: command.environmentVariables ?? [],
        seeAlso: command.seeAlso ?? [],
      }
    : {}),
});

/** A command as a machine reads it: `agboss help <command> --json`, `agboss <command> --help --json`. */
export function describeCommand(name: string, command: CommandSpec): Record<string, unknown> {
  return {
    name,
    summary: command.summary,
    ...documentation(command),
    usage: command.usage,
    positionals: command.positionals ?? null,
    options: command.options.map(optionDescription),
    commonOptions: COMMON_OPTIONS.map(optionDescription),
    ...(command.subcommands === undefined
      ? {}
      : {
          subcommands: Object.entries(command.subcommands).map(([sub, spec]) =>
            describeCommand(`${name} ${sub}`, spec),
          ),
        }),
  };
}

/** Every command, for `agboss help --json`. */
export const describeCommands = (): Record<string, unknown>[] =>
  Object.entries(COMMANDS).map(([name, command]) => describeCommand(name, command));
