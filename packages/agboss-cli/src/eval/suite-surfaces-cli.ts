import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { Class } from "@agboss/core";
import {
  checkEvalSuite,
  cohortsOf,
  functionSourceDigest,
  type FoundEvalSuite,
  judgeWorldsOf,
  loadEvalSuites,
  surfacesOfSuite,
  suiteNodesOf,
  type Surface,
  type SurfaceContext,
} from "@agboss/core/internal";
import { assembleApplication, type CliApplication } from "../cli/cli-application.js";
import { loadOptions, textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { judgesWithConflictingFixtures } from "./judge-gate-trust.js";
import { withSourceDigests } from "./source-digest/sourced.js";
import { staticDigestsOf, type SourceProblem } from "./source-digest/static-digests.js";
import { projectRootOf } from "./project-root.js";

/** The surfaces of the eval suites of the application (#1466): what `eval surfaces`, `review`, `approve` and `eval run --affected` hash. */

const COMMAND = "eval surfaces";

/**
 * An inline function of a suite (a hook, a predicate) is digested with the closure of the suite class that
 * holds it: the analyzer's digest covers the captured in-project bindings and the helpers it calls, imports
 * stand as externals (decision 80). Where the suite has no digest the context keeps the default, which
 * fails closed on a function that reads anything from outside itself.
 */
export function withSuiteClosure(
  known: SurfaceContext & { readonly suiteClosureOf?: (cls: Class) => string | undefined },
  suite: Class,
): SurfaceContext {
  // the boundary of a component of the system under test is the one the gate's source digest has (#1467, decision 123)
  // where the context has a suite closure, none is none: a name two suites share, or a closure that may miss code, has no digest
  const closure =
    known.suiteClosureOf === undefined
      ? known.sourceDigestOf?.(suite)
      : known.suiteClosureOf(suite);
  if (closure === undefined) return known;
  return {
    ...known,
    functionDigest: (fn) =>
      createHash("sha256")
        .update(`${functionSourceDigest(fn)}\n${closure}`)
        .digest("hex"),
  };
}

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
    // the static assembly: what the profile resolves, never a secret (#1466 decision 97)
    work.assembled ??= await assembleApplication(
      context,
      loaded,
      textOption(context.values, "profile"),
      { withoutSecrets: true },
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

/** The nodes each case and each suite policy of the suites runs, by item id (#1589). */
function nodesOfSuites(
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
): ReadonlyMap<string, readonly string[]> {
  return new Map(
    suites.flatMap((one) => {
      const meta = checkEvalSuite(loaded.application, one.suite);
      const own = suiteNodesOf(loaded.application, meta);
      return [
        [`suite-policy:${one.name}`, own] as const,
        ...meta.cases.map((c) => [`case:${one.name}/${c.name}`, own] as const),
      ];
    }),
  );
}

const NO_SUITES = {
  surfaces: [],
  files: new Map<string, string>(),
  cohorts: new Map<string, readonly string[]>(),
  nodes: new Map<string, readonly string[]>(),
  sourceProblems: [],
};

/** The surfaces of the suites the selection names (every suite when it names none). */
export async function suiteSurfaces(
  context: CommandContext,
  loaded: CliApplication,
  known: SurfaceContext,
  suite: string | undefined,
  options: { readonly withSourceProblems?: boolean } = {},
): Promise<{
  readonly surfaces: readonly Surface[];
  readonly files: ReadonlyMap<string, string>;
  readonly cohorts: ReadonlyMap<string, readonly string[]>;
  /** The nodes each case and each suite policy runs, by item id (#1589): what `scope.nodes` of an intent change is checked against. */
  readonly nodes: ReadonlyMap<string, readonly string[]>;
  /** What the static source analysis could not vouch for (#1467). */
  readonly sourceProblems: readonly SourceProblem[];
}> {
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  if (suite !== undefined && !found.some((one) => one.name === suite))
    throw usageError(COMMAND, "usage.option-value", `no eval suite named "${suite}"`);
  const work: SurfaceWork = {};
  const surfaces: Surface[] = [];
  const chosen = found.filter((one) => suite === undefined || one.name === suite);
  if (chosen.length === 0 && options.withSourceProblems === false) return NO_SUITES;
  for (const one of chosen)
    surfaces.push(...(await surfacesOfFound(context, loaded, known, one, work)));
  const conflicting = judgesWithConflictingFixtures(surfaces);
  if (conflicting.length > 0)
    throw new CliError(
      "language",
      "eval.judge-fixtures-conflict",
      `judge ${conflicting.join(", ")} has different fixtures files in different suites — a judge is one signed item with one set of fixtures: keep one judges/<judge>.fixtures.jsonl for it`,
    );
  const cohorts = chosen.flatMap((one) => {
    const meta = checkEvalSuite(loaded.application, one.suite);
    return meta.cases.map((c) => [`case:${one.name}/${c.name}`, cohortsOf(meta, c)] as const);
  });
  // the second hash of a case, a suite's policy and a judge: its TypeScript source, read and never run; from the
  // application's own project, whatever folder the trust files are looked for in
  const digests = staticDigestsOf({
    root: projectRootOf(loaded.path.file, context.io.cwd),
    applicationFile: loaded.path.file,
  });
  return {
    surfaces: withSourceDigests(surfaces, digests),
    files: new Map(chosen.map((one) => [one.name, one.file])),
    cohorts: new Map(cohorts),
    nodes: nodesOfSuites(loaded, chosen),
    sourceProblems: digests.problems,
  };
}
