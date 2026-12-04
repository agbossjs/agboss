import type { Category, CommandSpec, GroupCommandSpec, LeafCommandSpec } from "./command-spec.js";
import type { OptionSpec } from "./options.js";

/** What `agboss help <command>` prints (#1494): layer, cost, options, examples, exit codes — all of a command's schema. */

const pad = (text: string, width: number): string => text.padEnd(width);

/** `--start <name>`, `--yes, -y`, `--against <path> (repeatable)`. */
const flagLabel = (option: OptionSpec): string =>
  `--${option.name}${option.value === undefined ? "" : ` ${option.value}`}${option.short === undefined ? "" : `, -${option.short}`}`;

const optionText = (option: OptionSpec): string =>
  [
    option.help,
    option.required === true ? " (required)" : "",
    option.multiple === true ? " (repeatable)" : "",
    option.choices === undefined ? "" : ` (one of ${option.choices.join(", ")})`,
    option.default === undefined ? "" : ` (default ${option.default})`,
  ].join("");

function optionLines(options: readonly OptionSpec[], width: number): string {
  return options
    .map((option) => `  ${pad(flagLabel(option), width)}  ${optionText(option)}`)
    .join("\n");
}

/** A section: its title and its body, or nothing for an empty body. */
const section = (title: string, body: string): string =>
  body === "" ? "" : `\n${title}:\n${body}\n`;

const indent = (lines: readonly string[]): string => lines.map((line) => `  ${line}`).join("\n");

/** `Layer: project-gate · Cost: llm · Network: optional · Mutates: read-only · Mode: headless`. */
const traitsLine = (command: LeafCommandSpec): string =>
  [
    `Layer: ${command.layer}`,
    `Cost: ${command.cost}`,
    `Network: ${command.network}`,
    `Mutates: ${command.mutates}`,
    `Mode: ${command.interactive}${command.humanOnly === true ? " · human-only (a hardware-key touch)" : ""}`,
  ].join(" · ");

/** The page of a command that runs. */
export function detailedHelp(
  name: string,
  command: LeafCommandSpec,
  common: readonly OptionSpec[],
): string {
  const width = Math.max(0, ...[...command.options, ...common].map((o) => flagLabel(o).length));
  const exitCodes = command.exitCodes.map(({ code, meaning }) => `${String(code)}  ${meaning}`);
  const variables = (command.environmentVariables ?? []).map(
    ({ name: variable, description }) => `${pad(variable, 24)} ${description}`,
  );
  const examples = command.examples.flatMap(({ command: line, description }) => [
    `${line}${description === undefined ? "" : `    # ${description}`}`,
  ]);
  return `agboss ${name} — ${command.summary}

${traitsLine(command)}

Usage: ${command.usage}
${section("Description", indent([command.description]))}${
    command.positionals === undefined ? "" : section("Positionals", indent([command.positionals]))
  }${section("Options", optionLines(command.options, width))}${section("Common options", optionLines(common, width))}${section("Examples", indent(examples))}${section("Exit codes", indent(exitCodes))}${section("Environment", indent(variables))}${section("See also", indent([(command.seeAlso ?? []).join(" · ")].filter((line) => line !== "")))}`;
}

/** The subcommands of a group, by the group they belong to (`eval`: Inspect & Plan, Run & Compare, …). */
function subcommandGroups(name: string, group: GroupCommandSpec): string {
  const subs = Object.entries(group.subcommands);
  const width = Math.max(...subs.map(([sub]) => sub.length));
  const categories = [...new Set<Category>(subs.map(([, spec]) => spec.category))];
  return categories
    .map((category) => {
      const lines = subs
        .filter(([, spec]) => spec.category === category)
        .map(
          ([sub, spec]) =>
            `  ${pad(sub, width)}  ${spec.summary}\n  ${pad("", width)}  ${spec.usage}`,
        );
      return `${category}\n${lines.join("\n")}`;
    })
    .join("\n\n")
    .concat(`\n\nagboss help ${name} <subcommand> — its options and examples.`);
}

/** The page of a command made of subcommands: its description and its verbs, by group. */
export function groupHelp(
  name: string,
  command: GroupCommandSpec,
  common: readonly OptionSpec[],
): string {
  const width = Math.max(0, ...common.map((o) => flagLabel(o).length));
  return `agboss ${name} — ${command.summary}

Usage: ${command.usage}
${section("Description", indent([command.description]))}
Subcommands:
${subcommandGroups(name, command)}
${section("Common options", optionLines(common, width))}`;
}

/** A command's own schema, for the completeness test and `help` alike: a leaf's flags and every subcommand's. */
export const isGroup = (command: CommandSpec): command is GroupCommandSpec =>
  command.subcommands !== undefined;
