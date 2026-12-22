import { readStatsFile } from "./stats-input.js";
import { applicationWarningsOf, type AssembledApplication } from "@agboss/core/internal";
import { profileCheckOf } from "./check-profiles.js";
import { assembleApplication, loadCliApplication, type CliApplication } from "./cli-application.js";
import { componentProblems } from "./check-environment.js";
import { effectProblems } from "./check-effects.js";
import { featureDeclarationProblems } from "./check-feature-declarations.js";
import { featureProblems } from "./check-features.js";
import { rawConsoleWarnings } from "./check-raw-console.js";
import { stateProblems } from "./check-state.js";
import { componentSourceOf } from "./component-source.js";
import { evalSuiteProblems } from "./check-eval-suites.js";
import { assemble, warningText, type Assembly, type CheckProblem } from "./check-problems.js";
import { checkReportOf, type CheckReport } from "./check-report.js";
import { textOption, type CommandContext } from "./context.js";
import { writeCheckedTypes } from "./flow-types.js";
import { checkProblemsOf } from "./types-problems.js";

/**
 * The language, layer 1 of the three (#1464): `agboss check` is a pure function of the source — the
 * same verdict on every machine, with no git, no network, no `process.env`, no other build. The
 * variables of the process, the repository's tests and cassettes and the neighbours' snapshots are
 * read by the other two layers (`gate check`, `check --against`). It reports errors and warnings;
 * only an error fails it (exit 3). Whether a warning fails the project is a line of the project
 * gate's policy (`language: { warnings: error }`), never a flag of this command.
 */

/** What the language found in one application. */
export interface LanguageCheck {
  readonly loaded: CliApplication;
  /** The application's path as it was set: problems name it. */
  readonly file: string;
  readonly assembly: Assembly;
  /** The worst-case report; undefined when the application did not assemble. */
  readonly report?: CheckReport;
  readonly problems: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
  /** What ran, in order, for `--json`. */
  readonly checks: readonly string[];
  /** The generated types file, relative to the project; undefined when not written. */
  readonly types?: string;
  /** What type generation says besides (`InputOf is flat …`): the envelope's warnings, never a finding. */
  readonly notes: readonly string[];
}

/** The context the language runs in: no variable of the process is visible to it. */
export const sourceOnly = (context: CommandContext): CommandContext => ({
  ...context,
  io: { ...context.io, env: {} },
});

/** Every language check after a successful assembly (assembly itself always runs first). */
function assembledFindings(
  context: CommandContext,
  loaded: CliApplication,
  assembled: AssembledApplication,
): {
  readonly problems: readonly CheckProblem[];
  readonly warnings: readonly CheckProblem[];
} {
  const file = loaded.path.shown;
  // both source checks read one program of the components the application reaches, opened once (#1651)
  const source = componentSourceOf(context, loaded.path.file);
  return {
    problems: [
      // every component of every start gets its dependencies: a missing provider is the source's problem
      ...componentProblems({ file, assembled, needsSecrets: false }),
      // a component keeps no state (#1460): the source of every component the application reaches
      ...stateProblems(source),
      // what a service says it does and what the components above it do (#1459)
      ...effectProblems(source),
      // a feature set is literal data (#1703): its versions hold only then
      ...featureProblems(source),
      ...featureDeclarationProblems(source),
    ],
    // the assembly's own warnings (#261): its budgets on an in-memory cost ledger, its pauses in memory
    warnings: [
      ...applicationWarningsOf(assembled).map((warning) => ({ file, ...warning })),
      // a component that writes to the global `console` (#1610): past the policies, off its trace
      ...rawConsoleWarnings(source),
    ],
  };
}

/**
 * Loads the application and checks it against the language: types written, the application assembled
 * (every rule at once), its report printed (#268 AC5), its components, eval suites and profiles
 * checked; the warnings printed as `warning:` lines. Nothing is read from the process.
 */
export async function languageCheck(context: CommandContext): Promise<LanguageCheck> {
  const pure = sourceOnly(context);
  const loaded = await loadCliApplication(pure, { projectEnv: false });
  const file = loaded.path.shown;
  // the flow's types (#272): .agboss/types.d.ts written before the checks report
  const typed = await writeCheckedTypes(context, loaded.path);
  const profile = textOption(context.values, "profile");
  const assembly = await assemble(file, () => assembleApplication(pure, loaded, profile));
  const after =
    assembly.kind === "failed"
      ? { problems: assembly.problems, warnings: [] }
      : assembledFindings(context, loaded, assembly.assembled);
  // --stats (#1550) reads a file for the report only: with none, the report is the one of the source alone
  const statsPath = textOption(context.values, "stats");
  const stats = statsPath === undefined ? undefined : readStatsFile(context, statsPath);
  const report = assembly.kind === "failed" ? undefined : checkReportOf(assembly.assembled, stats);
  if (report !== undefined) [...report.lines, ""].forEach(context.say);
  // Loop 0 of the eval pipeline (#396 S5): the suites assembled on the application that assembled
  const suites =
    assembly.kind === "failed"
      ? { suites: 0, problems: [], warnings: [] }
      : await evalSuiteProblems(context, loaded.application);
  // every profile of src/config/, the inactive ones too, schema-only; the editor's schema of them
  // a types file not written is never `ok` (#371, #376): generation's errors the assembly did not
  // report, and the assembly's own named by generation's files where it knew none
  const problems = checkProblemsOf(typed, [
    ...after.problems,
    ...suites.problems,
    ...(await profileCheckOf(loaded, assembly)),
  ]);
  const warnings = [...after.warnings, ...typed.warnings, ...suites.warnings];
  warnings.forEach((warning) => {
    context.say(warningText(warning));
  });
  return {
    loaded,
    file,
    assembly,
    ...(report === undefined ? {} : { report }),
    problems,
    warnings,
    checks: [
      "assembly",
      "components",
      "application",
      "statelessness",
      "effects",
      // assembly reads and checks every prompt (#199): its problems are reported as prompt.* by
      // assemble(); an application that assembled has none left
      "prompts",
      ...(suites.suites === 0 ? [] : ["eval-suites"]),
      ...(typed.types === undefined ? [] : ["types"]),
    ],
    ...(typed.types === undefined ? {} : { types: typed.types }),
    notes: typed.notes,
  };
}
