import { compatibilityFindings, type CompatibilityFindings } from "./cli/check-compatibility.js";
import { languageCheck, type LanguageCheck } from "./cli/check-language.js";
import { jsonProblem, problemBlock, warningText, type CheckProblem } from "./cli/check-problems.js";
import type { CheckReport } from "./cli/check-report.js";
import {
  flagOption,
  listOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError } from "./cli/errors.js";
import { deploymentVerdict } from "./deploy.js";
import { skillsField, syncCommandSkills } from "./cli/skills.js";
import { loadCliApplication } from "./cli/cli-application.js";
import { writeCheckedTypes } from "./cli/flow-types.js";

/** The report as `--json` carries it: everything but the printed lines. */
const reportData = ({ title, starts, environment }: CheckReport): Record<string, unknown> => ({
  title,
  // the printed lines of an expected figure are for the terminal: `--json` carries the figures
  starts: starts.map((one) =>
    Object.fromEntries(Object.entries(one).filter(([key]) => key !== "expectedLines")),
  ),
  ...(environment === undefined ? {} : { environment }),
});

/** The layer-1 failure: the language found an error. */
const languageFailure = (file: string, count: number): CliError =>
  new CliError("language", "check.failed", `${String(count)} problem(s) in ${file}`);

/**
 * `agboss check --sync-only` (#1464, decision 43): the one place the project's files are written
 * apart from the checks — the project skills synced (#305) and the types written, as best it can:
 * an application that does not load is no failure here. Nothing is checked.
 */
async function syncOnly(context: CommandContext): Promise<CommandOutcome> {
  const skills = syncCommandSkills(context);
  const warnings = [...skills.warnings];
  let types: string | undefined;
  try {
    const loaded = await loadCliApplication(context, { projectEnv: false });
    types = (await writeCheckedTypes(context, loaded.path)).types;
  } catch (error) {
    // a project that does not load yet is when the skills help most: say why, never fail
    const reason = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
    warnings.push(`types not written: ${reason}`);
  }
  return {
    result: { ...skillsField(skills), ...(types === undefined ? {} : { types }) },
    warnings,
  };
}

/** What `--json` carries of a language verdict. */
const resultOf = (checked: LanguageCheck, extra: Record<string, unknown> = {}) => ({
  application: checked.file,
  checks: checked.checks,
  problems: checked.problems.map(jsonProblem),
  warnings: checked.warnings.map(jsonProblem),
  ...(checked.types === undefined ? {} : { types: checked.types }),
  ...(checked.report === undefined ? {} : { report: reportData(checked.report) }),
  ...extra,
});

/** The compatibility layer's findings, printed after the language's own. */
function printFindings(
  context: CommandContext,
  problems: readonly CheckProblem[],
  warnings: readonly CheckProblem[],
): void {
  problems.forEach((problem) => {
    context.say(problemBlock(problem));
  });
  warnings.forEach((warning) => {
    context.say(warningText(warning));
  });
}

/** The language's verdict with the compatibility layer's added, when `--against` is given. */
function withCompatibility(context: CommandContext, checked: LanguageCheck) {
  const { assembly } = checked;
  const against = listOption(context.values, "against");
  const ran = against.length > 0 && assembly.kind === "ok";
  const found: CompatibilityFindings = ran
    ? compatibilityFindings(context, checked.file, assembly.assembled, against)
    : { problems: [], warnings: [] };
  return {
    found,
    checked: {
      ...checked,
      problems: [...checked.problems, ...found.problems],
      warnings: [...checked.warnings, ...found.warnings],
      checks: ran ? [...checked.checks, "compatibility"] : checked.checks,
    },
  };
}

/** The failure of a check that found problems: the language's first, else compatibility's. */
function failureOf(checked: LanguageCheck, incompatible: number): CliError {
  if (checked.problems.length > 0)
    return languageFailure(checked.file, checked.problems.length + incompatible);
  return new CliError(
    "compatibility",
    "check.incompatible",
    `${String(incompatible)} compatibility problem(s) in ${checked.file}`,
  );
}

/**
 * `agboss check [--against <path>]… [--sync-only] [--profile <p>] [--json]` — the language
 * (#1464): every workflow of the application, a pure function of the source, no API key. After the
 * assembly it prints the report (#268 AC5): the worst case of one call of each start and the process
 * variables its `defineEnv` references name. Exit 3 on an error, never on a warning. With
 * `--against`, the compatibility layer follows: the source against the snapshots of other builds
 * (exit 6).
 */
async function languageOutcome(context: CommandContext): Promise<CommandOutcome> {
  if (flagOption(context.values, "sync-only")) return syncOnly(context);
  const language = await languageCheck(context);
  const { found, checked } = withCompatibility(context, language);
  printFindings(context, checked.problems, found.warnings);
  if (checked.problems.length === 0)
    context.say(`ok: ${checked.file} — ${checked.checks.join(", ")}`);
  const result = resultOf(checked);
  return checked.problems.length === 0
    ? { result, warnings: checked.notes }
    : { result, failure: failureOf(language, found.problems.length), warnings: checked.notes };
}

/** The language's verdict and, with `--deployment`, the manifests' (#1617): the first failure is the exit. */
export const handle: CommandHandler = async (context) => {
  const outcome = await languageOutcome(context);
  const path = textOption(context.values, "deployment");
  if (path === undefined || flagOption(context.values, "sync-only")) return outcome;
  const deployment = await deploymentVerdict(context, path);
  const failure = outcome.failure ?? deployment.failure;
  return {
    ...outcome,
    result: { ...(outcome.result as Record<string, unknown>), deployment: deployment.result },
    warnings: [...(outcome.warnings ?? []), ...(deployment.warnings ?? [])],
    ...(failure === undefined ? {} : { failure }),
  };
};
