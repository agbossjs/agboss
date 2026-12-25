import { readFileSync } from "node:fs";
import { join } from "node:path";
import { planGenerate, type GenerateOptions } from "../scaffold/generate.js";
import { planTests } from "../scaffold/generate-test.js";
import { applicationPathOf } from "./application-path.js";
import type { Changes } from "../scaffold/write.js";
import { textOption, flagOption, type CommandContext, type CommandHandler } from "./context.js";
import { usageError } from "./errors.js";
import { regenerateFlowTypes } from "./flow-types.js";
import { dryRun, write } from "./scaffold-outcome.js";
import { skillsField, syncCommandSkills } from "./skills.js";

const GENERATE_OPTIONS = [
  "workflow",
  "application",
  "agent",
  "description",
  "template",
  "dir",
  "command",
  "tool",
  "folder",
  "url",
  "operations",
  "idempotency-header",
  "timeout",
  "auth",
  "target",
] as const;

/** The variables the plan adds to `.env.example`: the person's own `.env` is never written, so they are told. */
export function envNotesOf(root: string, plan: Changes): readonly string[] {
  const example = plan.modify.find(({ path }) => path === ".env.example");
  if (example === undefined) return [];
  const namesIn = (text: string): readonly string[] =>
    [...text.matchAll(/^(\w+)=/gmu)].flatMap(([, variable]) => variable ?? []);
  const known = new Set(namesIn(readFileSync(join(root, example.path), "utf8")));
  const added = namesIn(example.content).filter((variable) => !known.has(variable));
  return added.length === 0
    ? []
    : [
        `set ${added.join(", ")} in your .env: .env.example names ${added.length === 1 ? "it" : "them"} now`,
      ];
}

/** The plan of a kind, and what of it was left out: an eval case reads a kept execution first. */
async function planOf(
  context: CommandContext,
  kind: string,
  name: string,
  options: GenerateOptions,
): Promise<{ readonly plan: Changes; readonly notes: readonly string[] }> {
  if (kind !== "eval-case" && kind !== "ec") {
    const plan = await planGenerate(kind, name, options, context.io.cwd);
    return { plan, notes: envNotesOf(context.io.cwd, plan) };
  }
  const { evalCasePlanOf } = await import("./generate-eval-case.js");
  const { changes, skipped } = await evalCasePlanOf(context, name);
  return { plan: changes, notes: skipped.map((line) => `left out: ${line}`) };
}

/** The drafts `generate test` writes: for the given source files, or for every component with no test. */
function testPlanOf(
  context: CommandContext,
  files: readonly string[],
  missing: boolean,
): { readonly plan: Changes; readonly notes: readonly string[] } {
  const { changes, notes } = planTests(
    context.io.cwd,
    applicationPathOf(context).file,
    files,
    missing,
  );
  return { plan: changes, notes };
}

/** What was planned and what it left out. */
interface Planned {
  readonly plan: Changes;
  readonly notes: readonly string[];
}

/**
 * The plan of the command line: `generate test (<src-file>… | --missing)` plans drafts; any other
 * kind takes one `<name>`; `--missing` belongs to `test` alone.
 */
async function plannedBy(context: CommandContext): Promise<Planned> {
  const [kind, name, ...more] = context.positionals;
  const missing = flagOption(context.values, "missing");
  if (kind === "test") {
    const files = [name, ...more].flatMap((file) => (file === undefined ? [] : [file]));
    return testPlanOf(context, files, missing);
  }
  if (kind === undefined || name === undefined)
    throw usageError("generate", "usage.missing-argument", "expected <kind> <name>");
  if (missing || more.length > 0)
    throw usageError(
      "generate",
      "usage.unknown-option",
      missing ? "--missing belongs to generate test" : `unexpected argument ${more[0] ?? ""}`,
    );
  const options: GenerateOptions = {
    ...Object.fromEntries(
      GENERATE_OPTIONS.map((option) => [
        option.replace(/-(\w)/g, (_match, letter: string) => letter.toUpperCase()),
        textOption(context.values, option),
      ]),
    ),
    ...(flagOption(context.values, "sync") ? { sync: true } : {}),
  };
  return planOf(context, kind, name, options);
}

/** `agboss generate <kind> <name> [options]` — see `agboss help generate`. */
export const handle: CommandHandler = async (context) => {
  const { plan, notes } = await plannedBy(context);
  notes.forEach((note) => {
    context.say(`  ${note}`);
  });
  const count = plan.create.length + plan.modify.length;
  if (flagOption(context.values, "dry-run")) return dryRun(context, plan, `${String(count)} files`);
  const force = flagOption(context.values, "force");
  const reset = flagOption(context.values, "reset");
  // the project skills (#305) before the files: the agent that asked reads them next
  const skills = syncCommandSkills(context);
  const written = await write(context.io.cwd, plan, skillsField(skills), { force, reset });
  [...(written.created ?? []), ...(written.modified ?? []), ...(written.warnings ?? [])].forEach(
    (line) => {
      context.say(`  ${line}`);
    },
  );
  await regenerateFlowTypes(context, [...(written.created ?? []), ...(written.modified ?? [])]);
  return { ...written, warnings: [...(written.warnings ?? []), ...notes, ...skills.warnings] };
};
