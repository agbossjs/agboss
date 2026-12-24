import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ExecutionOutput } from "../../app/types.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import type { FuzzDtoOptions } from "./dto-generator.js";
import { FuzzRng } from "./fuzz-rng.js";
import type { ExploredFuzzPath, GraphFuzzViolation } from "./fuzz-types.js";
import { traversedEdgesOf, undoViolations, type PathPlace } from "./path-checks.js";
import { PathDirector } from "./path-director.js";
import { runPath, type PathRunOutcome, type PathRunSetup } from "./path-run.js";
import type { FileChoice, RefusedFile } from "./file-values.js";
import { refuserOf, readRefusalOf, type TakenPath } from "./refused-files.js";
import { defined } from "../defined.js";

/** One path of a workflow (#1623): run, its edges read, its invariants checked. */

/** What a workflow's paths share. */
export interface WorkflowFuzzSetup extends Omit<
  PathRunSetup,
  "graph" | "start" | "rng" | "orderFor" | "dto" | "files"
> {
  readonly graph: RuntimeGraph;
  /** The generator's options; each path adds its cursor. */
  readonly dto: FuzzDtoOptions;
  readonly seed: number;
  readonly maxLoopVisits: number;
}

/** One explored path and what it violated. */
export interface FuzzedPath {
  readonly path: ExploredFuzzPath;
  readonly violations: readonly GraphFuzzViolation[];
}

/** What a rejected run rejected with: the framework's error, with its code (a component's own throw is wrapped in one). */
const codeOf = (error: unknown): string => String((error as { readonly code?: unknown }).code);
const messageOf = (error: unknown): string => (error as Error).message;

/** A path already taken, to be taken again with a file its agents refuse. */
interface RefusalCase {
  readonly taken: TakenPath;
  readonly refused: RefusedFile;
}

/** The generator's options of a path: its cursor, and for a refused file the nominal values, which hold every file. */
function valuesOf({ dto }: WorkflowFuzzSetup, pathIndex: number, again: RefusalCase | undefined) {
  if (again === undefined) return { ...dto, cursor: pathIndex };
  // an example of the test's holds a file of its own
  return { ...dto, dtoExamples: new Map(), cursor: 0 };
}

/** One run of a path, and what steered it. */
interface SteeredRun {
  readonly start: string;
  readonly director: PathDirector;
  readonly outcome: PathRunOutcome;
}

/** Runs the path once, with the files of the choice `files`: a steered route is the same whatever they are. */
async function runSteered(
  setup: WorkflowFuzzSetup,
  pathIndex: number,
  steered: Pick<TakenPath, "pathIndex" | "covered">,
  again: RefusalCase | undefined,
  files: FileChoice,
): Promise<SteeredRun> {
  const { graph, seed } = setup;
  // a workflow has a start
  const start = defined(graph.starts[steered.pathIndex % graph.starts.length]);
  const rng = new FuzzRng(seed).fork(`${graph.workflow}:${String(steered.pathIndex)}`);
  const director = new PathDirector(graph, steered.covered, rng, setup.maxLoopVisits);
  const outcome = await runPath({
    ...setup,
    start,
    rng,
    dto: valuesOf(setup, pathIndex, again),
    files,
    orderFor: (nodeId) => director.orderFor(nodeId),
  });
  return { start, director, outcome };
}

/**
 * Runs the path until no agent on it refuses its files: which agent reads one is known only when the path has taken its
 * route. Each run again has files for the agent that refused as well; one that refuses those too ends it.
 */
async function runWithFiles(
  setup: WorkflowFuzzSetup,
  pathIndex: number,
  steered: Pick<TakenPath, "pathIndex" | "covered">,
): Promise<SteeredRun> {
  const agents: string[] = [];
  for (;;) {
    const run = await runSteered(setup, pathIndex, steered, undefined, { agents, turn: pathIndex });
    const refuser = refuserOf(run.outcome.error);
    if (refuser === undefined || agents.includes(refuser)) return run;
    agents.push(refuser);
  }
}

/** Runs path `pathIndex` of the workflow, steering towards edges `covered` does not hold yet, or as `again` was. */
export async function fuzzOnePath(
  setup: WorkflowFuzzSetup,
  pathIndex: number,
  covered: ReadonlySet<string>,
  again?: RefusalCase,
): Promise<FuzzedPath> {
  const { graph, seed } = setup;
  const { start, director, outcome } =
    again === undefined
      ? await runWithFiles(setup, pathIndex, { pathIndex, covered })
      : await runSteered(setup, pathIndex, again.taken, again, {
          agents: again.taken.agents,
          turn: again.taken.pathIndex,
          refused: again.refused,
        });
  // a variable with no value: nothing ran, and no other path would — a missing setting, not a finding
  if (outcome.error instanceof ConfigError.Environment) throw outcome.error;
  const place: PathPlace = { workflow: graph.workflow, pathIndex, seed };
  const { output } = outcome;
  const run =
    output === undefined
      ? failedPathOf(place, start, director, outcome)
      : endedPathOf(place, start, director, outcome, output);
  const path = again === undefined ? run : { ...run, refusedFile: again.refused };
  return {
    path,
    violations: [
      ...failuresOf(place, outcome, again?.refused),
      ...undoViolations(outcome.ledger, path.status, place),
    ],
  };
}

/** What is wrong with how the run ended: an error no path should end with, a refused file that was read. */
function failuresOf(
  place: PathPlace,
  outcome: PathRunOutcome,
  refused: RefusedFile | undefined,
): readonly GraphFuzzViolation[] {
  const { output, error } = outcome;
  const read = readRefusalOf(outcome, refused);
  const isExpected = refused !== undefined && refuserOf(error) !== undefined;
  return [
    ...(read === undefined
      ? []
      : [{ ...place, code: "fuzz.refused-file-read" as const, message: read }]),
    ...(output !== undefined || isExpected
      ? []
      : [
          {
            ...place,
            code: "fuzz.unexpected-runtime-error" as const,
            message: `[${codeOf(error)}] ${messageOf(error)}`,
          },
        ]),
  ];
}

/** What every explored path reports: where, its seed and its undos. */
function basePathOf(place: PathPlace, start: string, outcome: PathRunOutcome) {
  return {
    workflow: place.workflow,
    start,
    pathIndex: place.pathIndex,
    seed: place.seed,
    compensations: outcome.ledger.undos.map(({ action, compensator, reason, sequence }) => ({
      action,
      compensator,
      reason,
      sequence,
    })),
  };
}

/** A path whose run ended: the path it reported and the edges read from it. */
function endedPathOf(
  place: PathPlace,
  start: string,
  director: PathDirector,
  outcome: PathRunOutcome,
  output: ExecutionOutput,
): ExploredFuzzPath {
  return {
    ...basePathOf(place, start, outcome),
    visitedNodes: output.path,
    traversedEdges: traversedEdgesOf(director.graph, output.path, director.chosen),
    status: output.status,
    finish: output.finish?.name,
  };
}

/** A path whose run rejected: the nodes the fuzzer drove, the error's code, no edge counted. */
function failedPathOf(
  place: PathPlace,
  start: string,
  director: PathDirector,
  outcome: PathRunOutcome,
): ExploredFuzzPath {
  return {
    ...basePathOf(place, start, outcome),
    visitedNodes: [start, ...director.chosen.map((choice) => choice.node)],
    traversedEdges: [],
    status: "failed",
    errorCode: codeOf(outcome.error),
  };
}
