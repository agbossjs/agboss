import { ConfigError } from "../../core/error-families/config-errors.js";
import type { ExecutionOutput } from "../../app/types.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import type { FuzzDtoOptions } from "./dto-generator.js";
import { FuzzRng } from "./fuzz-rng.js";
import type { ExploredFuzzPath, GraphFuzzViolation } from "./fuzz-types.js";
import { traversedEdgesOf, undoViolations, type PathPlace } from "./path-checks.js";
import { PathDirector } from "./path-director.js";
import { runPath, type PathRunOutcome, type PathRunSetup } from "./path-run.js";
import { defined } from "../defined.js";

/** One path of a workflow (#1623): run, its edges read, its invariants checked. */

/** What a workflow's paths share. */
export interface WorkflowFuzzSetup extends Omit<
  PathRunSetup,
  "graph" | "start" | "rng" | "orderFor" | "dto"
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

/** Runs path `pathIndex` of the workflow, steering towards edges `covered` does not hold yet. */
export async function fuzzOnePath(
  setup: WorkflowFuzzSetup,
  pathIndex: number,
  covered: ReadonlySet<string>,
): Promise<FuzzedPath> {
  const { graph, seed } = setup;
  // a workflow has a start
  const start = defined(graph.starts[pathIndex % graph.starts.length]);
  const rng = new FuzzRng(seed).fork(`${graph.workflow}:${String(pathIndex)}`);
  const director = new PathDirector(graph, covered, rng, setup.maxLoopVisits);
  const outcome = await runPath({
    ...setup,
    start,
    rng,
    dto: { ...setup.dto, cursor: pathIndex },
    orderFor: (nodeId) => director.orderFor(nodeId),
  });
  // a variable with no value: nothing ran, and no other path would — a missing setting, not a finding
  if (outcome.error instanceof ConfigError.Environment) throw outcome.error;
  const place: PathPlace = { workflow: graph.workflow, pathIndex, seed };
  const { output, error } = outcome;
  const path =
    output === undefined
      ? failedPathOf(place, start, director, outcome)
      : endedPathOf(place, start, director, outcome, output);
  const failure: GraphFuzzViolation[] =
    output === undefined
      ? [
          {
            ...place,
            code: "fuzz.unexpected-runtime-error",
            message: `[${codeOf(error)}] ${messageOf(error)}`,
          },
        ]
      : [];
  return {
    path,
    violations: [...failure, ...undoViolations(outcome.ledger, path.status, place)],
  };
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
