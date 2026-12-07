import { ConfigError } from "@agboss/core";
import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  FlowTypesStatus,
  GENERATED_TYPES_FILE,
  writeFlowTypes,
  type FlowTypesResult,
} from "@agboss/core/internal";
import { configuredApplicationOf, type ApplicationPath } from "./application-path.js";
import { problemText, type CheckProblem } from "./check-problems.js";
import { loadOptions, type CommandContext } from "./context.js";
import { CliError } from "./errors.js";

/**
 * Type generation in the CLI (#272 S2, S7): `agboss check` on the application's module analyses its
 * workflows and writes `.agboss/types.d.ts` before it reports; `agboss generate` regenerates the file at
 * its end. A module without a workflow is a problem for `agboss check` (#376), left alone by
 * `agboss generate`.
 */

/** The `src/` folder a module lives in (the nearest ancestor of that name), if any. */
function sourceRootOf(module: string): string | undefined {
  const parts = module.split(sep);
  const at = parts.lastIndexOf("src");
  return at < 0 ? undefined : parts.slice(0, at + 1).join(sep);
}

/**
 * A module `agboss check` does not load for its types: tests, declarations, dependencies, output, and
 * the executables — `scripts/` and `bin/` modules run when imported, they declare no components.
 */
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([
  "node_modules",
  ".agboss",
  "dist",
  "scripts",
  "bin",
]);

const isSkipped = (path: string): boolean => {
  const parts = path.split(sep);
  return (
    !/\.[cm]?ts$/.test(path) ||
    /\.d\.[cm]?ts$/.test(path) ||
    /\.(test|spec)(-d)?\.[cm]?ts$/.test(path) ||
    parts.some((part) => SKIPPED_FOLDERS.has(part))
  );
};

/**
 * The module and every other source module of its `src/` (#1324g): one `.agboss/types.d.ts` holds
 * the types of every workflow and every decorated class of the project — a component no workflow
 * reaches (under test), a tool-only application's — so checking one keeps the others'. Tests,
 * declarations and dependencies are left out. A module outside a `src/` is generated alone.
 */
function workflowModulesOf(project: string, file: string): string[] {
  const given = resolve(project, file);
  const root = sourceRootOf(given);
  if (root === undefined) return [given];
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => !isSkipped(path))
    .sort()
    .map((path) => join(root, path));
  return [given, ...found.filter((path) => path !== given)];
}

/**
 * The application `package.json` sets, none when it sets none or cannot be read (a missing file, a
 * path that is not a string, invalid JSON): `--application` wins over `package.json` (#268 AC1), so
 * a broken setting there is not this check's failure — the types go to the project's file as before.
 * (A package.json that is not JSON still fails `agboss check`: its skills sync reads it, #305.)
 */
function configuredApplicationOfOrNone(project: string): ApplicationPath | undefined {
  try {
    return configuredApplicationOf(project);
  } catch (error) {
    if (error instanceof CliError) return undefined;
    throw error;
  }
}

/**
 * Where the types of `file` go (#468). The project's `.agboss/types.d.ts` belongs to the application
 * its `package.json` sets (and the workflows of that `src/`): checking another application — a test
 * fixture outside `src/` — writes `.agboss/types.<module path>.d.ts` instead, so the IDE's
 * diagnostics for the project's own application are not invalidated. Undefined: the project's file.
 */
function scopedTypesFileOf(project: string, file: string): string | undefined {
  const configured = configuredApplicationOfOrNone(project);
  if (configured === undefined) return undefined;
  const given = resolve(project, file);
  const root = sourceRootOf(given);
  if (given === configured.file || (root !== undefined && root === sourceRootOf(configured.file)))
    return undefined;
  const slug = relative(project, given)
    .replace(/\.[cm]?[jt]s$/, "")
    .split(sep)
    .filter((part) => part !== "" && part !== "..")
    .join("-");
  return join(dirname(GENERATED_TYPES_FILE), `types.${slug}.d.ts`);
}

const scopedOutFile = (project: string, file: string): { readonly outFile?: string } => {
  const outFile = scopedTypesFileOf(project, file);
  return outFile === undefined ? {} : { outFile };
};

/** The generator's result for one module; undefined when it is missing. */
async function generate(
  context: CommandContext,
  file: string,
): Promise<FlowTypesResult | undefined> {
  try {
    const result = await writeFlowTypes({
      files: workflowModulesOf(context.io.cwd, file),
      project: context.io.cwd,
      ...scopedOutFile(context.io.cwd, file),
      ...loadOptions(context),
    });
    return result;
  } catch (error) {
    // a missing module is reported by the old path as workflow.load, with its own message
    if (error instanceof ConfigError.WorkflowLoad) return undefined;
    throw error;
  }
}

const problemsOf = (file: string, result: FlowTypesResult): readonly CheckProblem[] =>
  result.errors.map((found) => ({ file, code: found.code, message: found.message }));

/** What writing the types gave `agboss check`: its warnings and notes, and the file if written. */
export interface TypesOutcome {
  /**
   * Always reported: generation's own `types.*` problems and a write that failed
   * (`[types.not-written]`, #371).
   */
  readonly problems: readonly CheckProblem[];
  /**
   * The file was not written: generation's other errors (`[dto.duplicate-name]` across workflows,
   * #371) — reported unless the assembly reports their code itself (`checkProblemsOf`).
   */
  readonly unwritten: readonly CheckProblem[];
  /** The analyser's warnings (`[flow.path-too-deep]`): the language's, an error only where the policy says so (#1464). */
  readonly warnings: readonly CheckProblem[];
  /** What generation says besides: printed, never a finding. */
  readonly notes: readonly string[];
  /** The written file, relative to the project; undefined when not written. */
  readonly types?: string;
}

/** Nothing typed, nothing to say. */
const NOTHING_TYPED: TypesOutcome = { problems: [], unwritten: [], warnings: [], notes: [] };

/** A file-system error (`EACCES`, `ENOTDIR`, …): the types file could not be written. */
const isFileSystemError = (error: unknown): error is Error =>
  error instanceof Error && "syscall" in error && typeof error.syscall === "string";

/** A failed write as a problem (#371 AC2): never `ok` when the file is not there. */
const notWritten = (file: string, error: Error): CheckProblem => ({
  file,
  code: "types.not-written",
  message: `${GENERATED_TYPES_FILE} was not written: ${error.message}`,
});

/**
 * No workflow found to type (#376): the application module exports none and the loader found no
 * workflow module beside it — never `ok`, the file was not written.
 */
const noFlow = (file: string): CheckProblem => ({
  file,
  code: "types.no-flow",
  message:
    `${GENERATED_TYPES_FILE} was not written: no workflow found to type — export the ` +
    `application's workflows from ${file} (export { MyWorkflow }), or keep it in the project's ` +
    "src/ folder beside its *.workflow.ts files",
});

/**
 * `agboss check` first writes `.agboss/types.d.ts` (#272 S7): the analyser's warnings (`[flow.path-too-deep]`)
 * and notes are reported here, generation's own problems returned; a rule violation is reported by
 * the assembly that follows (once).
 */
export async function writeCheckedTypes(
  context: CommandContext,
  application: ApplicationPath,
): Promise<TypesOutcome> {
  const file = application.shown;
  const result = await generate(context, application.file).catch((error: unknown) => {
    if (isFileSystemError(error)) return notWritten(file, error);
    throw error;
  });
  if (result === undefined) return NOTHING_TYPED;
  if (!("status" in result)) return { ...NOTHING_TYPED, problems: [result] };
  if (result.status === FlowTypesStatus.NoFlow)
    return { ...NOTHING_TYPED, problems: [noFlow(file)] };
  // a rule violation is the assembly's to report; generation's own codes are `types.*`. The
  // analyser's warnings are the language's warnings, every one of them (#769: the analyser's list,
  // never a copy of its codes here)
  const found = problemsOf(file, result);
  const isOwn = (problem: CheckProblem): boolean => problem.code.startsWith("types.");
  const problems = found.filter(isOwn);
  const warnings = result.warnings.map((problem) => ({ file, ...problem }));
  const { notes } = result;
  notes.forEach((line) => {
    context.say(line);
  });
  if (result.status !== FlowTypesStatus.Written)
    return {
      problems,
      unwritten: found.filter((problem) => !isOwn(problem)),
      warnings,
      notes,
    };
  const types = relative(context.io.cwd, result.outFile);
  context.say(`types: ${types}`);
  return { problems, unwritten: [], warnings, notes, types };
}

/** The end of `agboss generate`: regenerates the types of the workflow it changed, if v2. */
export async function regenerateFlowTypes(
  context: CommandContext,
  changed: readonly string[],
): Promise<void> {
  const workflow = changed.find((path) => path.endsWith(".workflow.ts"));
  if (workflow === undefined) return;
  const result = await generate(context, workflow).catch((error: unknown) => {
    // generate never validated the workflow: a module that does not load is reported, not fatal
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    context.warn(`types not regenerated: ${reason ?? ""} — run agboss check`);
    return undefined;
  });
  if (result === undefined || result.status === FlowTypesStatus.NoFlow) return;
  if (result.status === FlowTypesStatus.Written)
    context.say(`  types: ${relative(context.io.cwd, result.outFile)}`);
  else
    problemsOf(workflow, result).forEach((problem) => {
      context.warn(problemText(problem));
    });
}
