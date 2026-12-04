import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Class } from "@agboss/core";
import {
  checkEvalSuite,
  functionSourceDigest,
  type FoundEvalSuite,
  judgeWorldsOf,
  loadEvalSuites,
  SurfaceError,
  surfacesOfSuite,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import {
  assembleApplication,
  loadCliApplication,
  type CliApplication,
} from "../cli/cli-application.js";
import {
  flagOption,
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { componentDigestsOf, type ComponentDigest } from "../analysis/source-digest.js";
import { openSourceProject } from "../analysis/source-project.js";
import { applicationIdentityOf } from "./application-identity.js";
import { judgesWithConflictingFixtures } from "./judge-gate-trust.js";
import { policySurfaceOf } from "./project-policy.js";

/**
 * `agboss eval surfaces [--suite <name> | --judge <name> | --policy | --all] [--json]` (#1466, #1480):
 * every protected surface of the project — what a signature would cover — with the parts of each
 * and its hash. Nothing runs, no model is called, no key is needed. The state of each (draft, approved,
 * stale, orphaned) is what `eval review` adds.
 */

const COMMAND = "eval surfaces";

/**
 * An inline function of a suite (a hook, a predicate) is digested with the closure of the suite class that
 * holds it: the analyzer's digest covers the captured in-project bindings and the helpers it calls, imports
 * stand as externals (decision 80). Where the suite has no digest the context keeps the default, which
 * fails closed on a function that reads anything from outside itself.
 */
function withSuiteClosure(known: SurfaceContext, suite: Class): SurfaceContext {
  const closure = known.sourceDigestOf?.(suite);
  if (closure === undefined) return known;
  return {
    ...known,
    functionDigest: (fn) =>
      createHash("sha256")
        .update(`${functionSourceDigest(fn)}\n${closure}`)
        .digest("hex"),
  };
}

/** The nearest folder above `file` with a `package.json`: the project the file is in; the working directory when none. */
function projectRootOf(file: string, cwd: string): string {
  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir))
    if (existsSync(join(dir, "package.json"))) return dir;
  return cwd;
}

/** A context that also tells how far the analyzer could vouch for a class's digest (#863). */
export interface SourceContext extends SurfaceContext {
  /** `complete`: the closure holds every symbol; `incomplete`: a dynamic import may hide code; `unknown`: the project holds no such component. */
  readonly closureOf: (cls: Class) => "complete" | "incomplete" | "unknown";
}

/**
 * The digest a context gives a class: the source closure of the component, by its class name — the
 * project opened from the application's file, and only when a surface asks for one.
 */
export function contextOf(root: string, application: string): SourceContext {
  let digests: ReadonlyMap<string, ComponentDigest> | undefined;
  const digestsOf = (): ReadonlyMap<string, ComponentDigest> => {
    digests ??= componentDigestsOf(
      openSourceProject({ root, files: [relative(root, application)] }),
    );
    return digests;
  };
  return {
    sourceDigestOf: (cls) => digestsOf().get(cls.name)?.digest,
    closureOf: (cls) => {
      const found = digestsOf().get(cls.name);
      if (found === undefined) return "unknown";
      return found.complete ? "complete" : "incomplete";
    },
  };
}

/** Which surfaces are asked for. */
export interface Selection {
  readonly suite?: string;
  readonly judge?: string;
  readonly policyOnly?: boolean;
  /** The project's policy goes with a suite's: it is an item of the ledger too. */
  readonly withPolicy?: boolean;
}

const wantsPolicy = (selection: Selection): boolean =>
  selection.policyOnly === true ||
  selection.withPolicy === true ||
  (selection.suite === undefined && selection.judge === undefined);

/** What the surfaces of several suites share: the application, assembled once and only when a suite names a judge. */
export interface SurfaceWork {
  assembled?: Awaited<ReturnType<typeof assembleApplication>>;
}

/** The surfaces of one suite: its policy, its cases and the judges it or its cases name. */
export async function surfacesOfFound(
  context: CommandContext,
  loaded: CliApplication,
  known: SurfaceContext,
  one: FoundEvalSuite,
  work: SurfaceWork,
): Promise<readonly Surface[]> {
  const meta = checkEvalSuite(loaded.application, one.suite);
  const hasJudges = meta.judges.length > 0 || meta.cases.some((c) => (c.judges ?? []).length > 0);
  let worlds: Awaited<ReturnType<typeof judgeWorldsOf>> | undefined;
  if (hasJudges) {
    // a judge is what the workflow and the profile it is judged in resolve (#871)
    work.assembled ??= await assembleApplication(
      context,
      loaded,
      textOption(context.values, "profile"),
    );
    worlds = await judgeWorldsOf(work.assembled, meta, context.io.env);
  }
  return surfacesOfSuite(
    meta,
    worlds === undefined
      ? withSuiteClosure(known, one.suite)
      : { ...withSuiteClosure(known, one.suite), judgeWorldOf: (cls) => worlds.get(cls) },
    { dir: dirname(one.file) },
  );
}

/** The surfaces of the suites the selection names (every suite when it names none). */
async function suiteSurfaces(
  context: CommandContext,
  loaded: CliApplication,
  known: SurfaceContext,
  suite: string | undefined,
): Promise<{ readonly surfaces: readonly Surface[]; readonly files: ReadonlyMap<string, string> }> {
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  if (suite !== undefined && !found.some((one) => one.name === suite))
    throw usageError(COMMAND, "usage.option-value", `no eval suite named "${suite}"`);
  const work: SurfaceWork = {};
  const surfaces: Surface[] = [];
  const chosen = found.filter((one) => suite === undefined || one.name === suite);
  for (const one of chosen)
    surfaces.push(...(await surfacesOfFound(context, loaded, known, one, work)));
  const conflicting = judgesWithConflictingFixtures(surfaces);
  if (conflicting.length > 0)
    throw new CliError(
      "language",
      "eval.judge-fixtures-conflict",
      `judge ${conflicting.join(", ")} has different fixtures files in different suites — a judge is one signed item with one set of fixtures: keep one judges/<judge>.fixtures.jsonl for it`,
    );
  return { surfaces, files: new Map(chosen.map((one) => [one.name, one.file])) };
}

/** The project's root: `--project`, else the folder of the application's `package.json`. */
export function rootOf(context: CommandContext, applicationFile: string): string {
  const given = textOption(context.values, "project");
  return given === undefined
    ? projectRootOf(applicationFile, context.io.cwd)
    : resolve(context.io.cwd, given);
}

/** Every surface the command was asked for, by item id; a surface that cannot be hashed is a project error. */
export async function collectSurfaces(
  context: CommandContext,
  selection: Selection = {},
): Promise<{
  readonly surfaces: ReadonlyMap<string, Surface>;
  readonly root: string;
  /** Where each suite's file is, by the suite's name: the drafts of a suite are beside it. */
  readonly suiteFiles: ReadonlyMap<string, string>;
  /** The hash of the project's policy surface, whether or not the selection lists it: a baseline records it (#863). */
  readonly projectPolicy: string;
  /** The identity of the application a workflow suite runs on, read on demand (#863); none when the analyzer holds no such class. */
  readonly applicationDigestOf: () => string | undefined;
}> {
  const loaded = await loadCliApplication(context);
  const root = rootOf(context, loaded.path.file);
  const known = contextOf(root, loaded.path.file);
  const list: Surface[] = [];
  let suiteFiles: ReadonlyMap<string, string> = new Map();
  let projectPolicy = "";
  try {
    const policy = policySurfaceOf(root, known);
    projectPolicy = policy.hash;
    if (wantsPolicy(selection)) list.push(policy);
    if (selection.policyOnly !== true) {
      const suites = await suiteSurfaces(context, loaded, known, selection.suite);
      list.push(...suites.surfaces);
      suiteFiles = suites.files;
    }
  } catch (error) {
    if (error instanceof SurfaceError)
      throw new CliError("language", "eval.surface-uncanonical", error.message);
    throw error;
  }
  return {
    surfaces: new Map(list.map((one) => [one.itemId, one])),
    root,
    suiteFiles,
    projectPolicy,
    applicationDigestOf: () =>
      applicationIdentityOf(root, loaded.path.file, loaded.application, known).digest,
  };
}

const line = (one: Surface): string =>
  `${one.hash.slice(0, 12)}  ${one.itemId}  [${Object.keys(one.parts).join(", ")}]`;

/** The selection the options name; `--suite`, `--judge`, `--policy` and `--all` are exclusive. */
function selectionOf(context: CommandContext): Selection {
  const suite = textOption(context.values, "suite");
  const judge = textOption(context.values, "judge");
  const policyOnly = flagOption(context.values, "policy");
  const chosen = [
    suite,
    judge,
    policyOnly ? "" : undefined,
    flagOption(context.values, "all") ? "" : undefined,
  ];
  if (chosen.filter((one) => one !== undefined).length > 1)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--suite, --judge, --policy and --all are exclusive",
    );
  return {
    ...(suite === undefined ? {} : { suite }),
    ...(judge === undefined ? {} : { judge }),
    policyOnly,
  };
}

export async function evalSurfacesCommand(context: CommandContext): Promise<CommandOutcome> {
  const selection = selectionOf(context);
  const { surfaces } = await collectSurfaces(context, selection);
  const judge = selection.judge;
  const listed = [...surfaces.values()]
    .filter((one) => judge === undefined || one.itemId === `judge:${judge}`)
    .sort((a, b) => (a.itemId < b.itemId ? -1 : 1));
  if (judge !== undefined && listed.length === 0)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `no judge named "${judge}" in the project's suites`,
    );
  for (const one of listed) context.say(line(one));
  return { result: { surfaces: listed } };
}
