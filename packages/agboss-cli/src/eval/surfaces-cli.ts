import { resolve } from "node:path";
import { SurfaceError, type Surface, type TargetIdentity } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { compareText } from "../analysis/closure-text.js";
import { contextOf } from "./source-context.js";
import { applicationIdentityOf } from "./application-identity.js";
import { suiteSurfaces } from "./suite-surfaces-cli.js";
import { targetIdentityReaderOf } from "./target-identity.js";
import { gatesOf, policySurfaceOf, runnerBoundaryWarningOf } from "./project-policy.js";
import { readIntentFiles, type IntentFiles } from "./intent-files.js";
import { projectRootOf } from "./project-root.js";
import type { SourceProblem } from "./source-digest/static-digests.js";

/**
 * `agboss eval surfaces [--suite <name> | --judge <name> | --policy | --all] [--json]` (#1466, #1480):
 * every protected surface of the project — what a signature would cover — with the parts of each
 * and its hash. Nothing runs, no model is called, no key is needed. The state of each (draft, approved,
 * stale, orphaned) is what `eval review` adds.
 */

const COMMAND = "eval surfaces";

/** Which surfaces are asked for. */
export interface Selection {
  readonly suite?: string;
  readonly judge?: string;
  readonly policyOnly?: boolean;
  /** The project's policy goes with a suite's: it is an item of the ledger too. */
  readonly withPolicy?: boolean;
  /** The intent changes are items of the ledger (#1449) and go with the selection of `review`, `approve` and the gate, never with a baseline's surfaces. */
  readonly withIntents?: boolean;
  /** Set to `false` by commands that never read `sourceProblems`, so static digesting is skipped when no suite matches. */
  readonly withSourceProblems?: boolean;
}

const wantsPolicy = (selection: Selection): boolean =>
  selection.policyOnly === true ||
  selection.withPolicy === true ||
  (selection.suite === undefined && selection.judge === undefined);

/** The project's root: `--project`, else the folder of the application's `package.json`. */
export function rootOf(context: CommandContext, applicationFile: string): string {
  const given = textOption(context.values, "project");
  return given === undefined
    ? projectRootOf(applicationFile, context.io.cwd)
    : resolve(context.io.cwd, given);
}

/** What `collectSurfaces` found. */
export interface CollectedSurfaces {
  readonly surfaces: ReadonlyMap<string, Surface>;
  readonly root: string;
  /** Where each suite's file is, by the suite's name: the drafts of a suite are beside it. */
  readonly suiteFiles: ReadonlyMap<string, string>;
  /** The cohorts of each case by its item id (`tag:refund`, `region:eu`, `*`): `eval deprecate --tag` selects by them. */
  readonly cohorts: ReadonlyMap<string, readonly string[]>;
  /** The nodes each case and suite policy runs, by item id (#1589). */
  readonly nodes: ReadonlyMap<string, readonly string[]>;
  /** The hash of the project's policy surface, whether or not the selection lists it: a baseline records it (#863). */
  readonly projectPolicy: string;
  /** The identity of the application a workflow suite runs on, read on demand (#863); none when the analyzer holds no such class. */
  readonly applicationDigestOf: () => string | undefined;
  /** The identity of the node a suite of one node runs (decision 145), read on demand; `undefined` for a workflow suite or an unknown name. */
  readonly targetIdentityOf: (suite: string) => Promise<TargetIdentity | undefined>;
  /** The intent changes of the project (#1449): items of the ledger, read from `eval-suites/intent-changes/`. */
  readonly intentFiles: IntentFiles;
  /** What the static source analysis could not vouch for (#1467): an item it touches has no source digest, and is not signed. */
  readonly sourceProblems: readonly SourceProblem[];
}

/** Every surface the command was asked for, by item id; a surface that cannot be hashed is a project error. */
export async function collectSurfaces(
  context: CommandContext,
  selection: Selection = {},
): Promise<CollectedSurfaces> {
  const loaded = await loadCliApplication(context);
  const root = rootOf(context, loaded.path.file);
  const known = contextOf(root, loaded.path.file);
  const list: Surface[] = [];
  let suiteFiles: ReadonlyMap<string, string> = new Map();
  let cohorts: ReadonlyMap<string, readonly string[]> = new Map();
  let nodes: ReadonlyMap<string, readonly string[]> = new Map();
  let projectPolicy: string;
  let sourceProblems: readonly SourceProblem[] = [];
  const intentFiles = readIntentFiles(root);
  try {
    const policy = policySurfaceOf(root, known);
    projectPolicy = policy.hash;
    if (wantsPolicy(selection)) list.push(policy);
    if (selection.policyOnly !== true) {
      const suites = await suiteSurfaces(context, loaded, known, selection.suite, selection);
      sourceProblems = suites.sourceProblems;
      list.push(...suites.surfaces);
      suiteFiles = suites.files;
      cohorts = suites.cohorts;
      nodes = suites.nodes;
      if (selection.withIntents === true) list.push(...intentFiles.surfaces);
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
    cohorts,
    nodes,
    projectPolicy,
    intentFiles,
    sourceProblems,
    applicationDigestOf: () =>
      applicationIdentityOf(root, loaded.path.file, loaded.application, known).digest,
    targetIdentityOf: targetIdentityReaderOf(context, loaded, known),
  };
}

/** The parts of a surface in one line; the files of the project's policy are counted, `--json` lists each. */
function partsLine(one: Surface): string {
  const names = Object.keys(one.parts);
  const files = names.filter((name) => name.startsWith("file:")).length;
  const others = names.filter((name) => !name.startsWith("file:"));
  return (files === 0 ? others : [...others, `${String(files)} files`]).join(", ");
}

const line = (one: Surface): string =>
  `${one.hash.slice(0, 12)}  ${one.itemId}  [${partsLine(one)}]`;

/** The selection the options name; `--suite`, `--judge`, `--policy` and `--all` are exclusive. */
function selectionOf(context: CommandContext): Selection {
  const suite = textOption(context.values, "suite");
  const judge = textOption(context.values, "judge");
  const policyOnly = flagOption(context.values, "policy");
  const chosen = [
    suite !== undefined,
    judge !== undefined,
    policyOnly,
    flagOption(context.values, "all"),
  ];
  if (chosen.filter(Boolean).length > 1)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--suite, --judge, --policy and --all are exclusive",
    );
  return { suite, judge, policyOnly };
}

export async function evalSurfacesCommand(context: CommandContext): Promise<CommandOutcome> {
  const selection = selectionOf(context);
  const { surfaces, root } = await collectSurfaces(context, {
    ...selection,
    withSourceProblems: false,
  });
  const boundary = runnerBoundaryWarningOf(root, gatesOf(root));
  if (boundary !== undefined && wantsPolicy(selection)) context.say(`warning: ${boundary}`);
  const judge = selection.judge;
  const listed = [...surfaces.values()]
    .filter((one) => judge === undefined || one.itemId === `judge:${judge}`)
    .sort((a, b) => compareText(a.itemId, b.itemId));
  if (judge !== undefined && listed.length === 0)
    throw usageError(
      COMMAND,
      "usage.option-value",
      `no judge named "${judge}" in the project's suites`,
    );
  for (const one of listed) context.say(line(one));
  return { result: { surfaces: listed } };
}
