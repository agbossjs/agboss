import type { ApplicationClass } from "../../application/types.js";
import type { Class, ServiceEntry } from "../../components/injection.js";
import type { ProfileSelection } from "../../config/profile-names.js";
import type { TenantValues } from "../../flow/context/context-values.js";
import { edgeKey } from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { TestEnvironment } from "../environment.js";
import { TestSetupError } from "../errors.js";
import type { FuzzDtoOptions } from "./dto-generator.js";
import { GraphFuzzError } from "./fuzz-errors.js";
import { fileReadersOf, type FileReader } from "./file-values.js";
import { fuzzOnePath, type FuzzedPath, type WorkflowFuzzSetup } from "./fuzz-one-path.js";
import { recordFuzzSummary } from "./fuzz-summary.js";
import { readersOn, REFUSED_FILES, type TakenPath } from "./refused-files.js";
import { fuzzSeedOf } from "./fuzz-rng.js";
import type {
  ExploredFuzzPath,
  GraphFuzzReport,
  GraphFuzzViolation,
  WorkflowFuzzReport,
} from "./fuzz-types.js";

/**
 * `fuzzWorkflowPaths(Application, { seed })` (#1623): every workflow's compiled graph explored at
 * `$0` on the real runtime — each path a fresh in-memory test environment, its nodes answered with
 * generated `@Dto` values and steered to an edge no path took yet (routes, `oneOf` branches,
 * `.onError` side paths, a join's errors, a `forEachItem` past `maxItems`) — until every edge is
 * covered or `maxPathsPerWorkflow` paths ran. Each path's undos are checked newest first, each
 * `Compensated`, none left open. A generated file is one the agents that read it take; one they refuse is a case of its
 * own (`refused-files.ts`), after the others and within the same limit. Where agents of one DTO share no type, a path refused
 * for its file is run again with a file the next one takes. A violation throws `GraphFuzzError` naming the seed and the path.
 *
 * Not steered yet (#1736) — their edges count only when the generated values happen to reach them,
 * else they are `fuzz.uncovered-edges`: a quorum's arbiters (`joinQuorum` / `joinQuorumGroups`), a
 * child workflow's finish and failure (the parent's `.onFinish(F, …)` and `.onError(…)` after
 * `.toWorkflow(W)`), pauses (external tasks, tool approvals) and a model router in
 * `toRouter(R).chooseMany([…])`. `workflows` or `requireFullEdgeCoverage: false` scope such a run.
 */

/** What `fuzzWorkflowPaths` takes. */
export interface FuzzWorkflowPathsOptions extends FuzzDtoOptions {
  /** The workflows to fuzz; default every workflow of the application (children too). */
  readonly workflows?: readonly Class[];
  /** The most paths run per workflow (default 128): a search that stops there with edges left fails with its counts. */
  readonly maxPathsPerWorkflow?: number;
  /** How often a path may visit a node of a loop before it is steered out (default 1). */
  readonly maxLoopVisits?: number;
  /**
   * Classes whose own code runs (a `DecidedBy.Code` router, an action) on the generated values; with
   * any, every workflow runs all `maxPathsPerWorkflow` paths, each meeting the next boundary values —
   * the last two with a file an agent refuses, where one reads files.
   */
  readonly realComponents?: readonly Class[];
  /** Services the application's container creates instead (what the real components reach). */
  readonly services?: readonly ServiceEntry[];
  /** The tenant every path runs for (as `testWith`'s). */
  readonly tenant?: TenantValues & Readonly<Record<string, unknown>>;
  /** The execution-context values every path runs with (as `testWith`'s). */
  readonly execution?: Readonly<Record<string, unknown>>;
  /** The profiles layered on the application (as `testWith`'s); default `test`. */
  readonly profile?: ProfileSelection | undefined;
  /**
   * Whether an edge no path took is a violation: default `true`, `false` when `realComponents` are
   * given — an explicit `true` enforces it with them too. The report lists the uncovered edges either way.
   */
  readonly requireFullEdgeCoverage?: boolean;
  /** Whether violations throw `GraphFuzzError` (default `true`); `false` returns them in the report. */
  readonly throwOnViolation?: boolean;
}

const DEFAULT_MAX_PATHS = 128;

/** A count option: a whole number from 1. */
function countOption(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TestSetupError({
      message: `fuzzWorkflowPaths: ${name} must be a whole number from 1`,
    });
  return value;
}

/** The graphs to fuzz: the ones asked for, else all. */
function graphsOf(
  all: readonly RuntimeGraph[],
  wanted: readonly Class[] | undefined,
): readonly RuntimeGraph[] {
  if (wanted === undefined) return all;
  return wanted.map((workflow) => {
    const graph = all.find((one) => one.type === workflow);
    if (graph === undefined)
      throw new TestSetupError({
        message: `fuzzWorkflowPaths: ${workflow.name} is not a workflow of the application`,
      });
    return graph;
  });
}

/** The path `taken` once more for each limit of the agents' files, as many as `maxPaths` leaves after `run` of them. */
async function refusalPaths(
  setup: WorkflowFuzzSetup,
  taken: TakenPath | undefined,
  run: number,
  maxPaths: number,
): Promise<readonly FuzzedPath[]> {
  if (taken === undefined) return [];
  const fuzzed: FuzzedPath[] = [];
  for (const [at, refused] of REFUSED_FILES.slice(0, maxPaths - run).entries())
    fuzzed.push(await fuzzOnePath(setup, run + at, taken.covered, { taken, refused }));
  return fuzzed;
}

/**
 * Whether a workflow needs no further ordinary path with `left` places to go: every edge is covered or, for real code, only the
 * places of the refusals are left — which an edge that has to be covered comes before.
 */
function isEnough(at: {
  readonly isCovered: boolean;
  readonly isCoverageRequired: boolean;
  readonly isExhaustive: boolean;
  /** A path that read a file: without one there is nothing to refuse. */
  readonly read: TakenPath | undefined;
  readonly left: number;
}): boolean {
  if (!at.isExhaustive) return at.isCovered;
  const isRefusalsTurn = at.read !== undefined && at.left <= REFUSED_FILES.length;
  return isRefusalsTurn && (at.isCovered || !at.isCoverageRequired);
}

/** One workflow's paths until every edge is covered or the limit is reached. */
async function fuzzWorkflow(
  setup: WorkflowFuzzSetup,
  maxPaths: number,
  isCoverageRequired: boolean,
  isExhaustive: boolean,
  readers: readonly FileReader[],
): Promise<{ readonly report: WorkflowFuzzReport; readonly violations: GraphFuzzViolation[] }> {
  const edges = setup.graph.analysis.graph.edges.map(edgeKey);
  const covered = new Set<string>();
  const paths: ExploredFuzzPath[] = [];
  const violations: GraphFuzzViolation[] = [];
  const keep = (fuzzed: FuzzedPath): void => {
    paths.push(fuzzed.path);
    violations.push(...fuzzed.violations);
  };
  // the first path that gave an agent a file
  let read: TakenPath | undefined;
  // real code is fed every path's values: it runs every path the limit allows but the refusal's, not only to coverage
  // `Array(n).keys()` is the n indexes with no counter to mutate: the loop ends at the limit whatever else changes
  for (const index of Array<never>(maxPaths).keys()) {
    const isCovered = covered.size >= edges.length;
    if (isEnough({ isCovered, isCoverageRequired, isExhaustive, read, left: maxPaths - index }))
      break;
    const before = new Set(covered);
    const fuzzed = await fuzzOnePath(setup, index, covered);
    keep(fuzzed);
    const agents = readersOn(readers, fuzzed.path.visitedNodes);
    if (agents.length > 0) read ??= { pathIndex: index, covered: before, agents };
    for (const key of fuzzed.path.traversedEdges) covered.add(key);
  }
  for (const fuzzed of await refusalPaths(setup, read, paths.length, maxPaths)) keep(fuzzed);
  const uncovered = edges.filter((key) => !covered.has(key));
  if (uncovered.length > 0 && isCoverageRequired)
    violations.push({
      code: "fuzz.uncovered-edges",
      workflow: setup.graph.workflow,
      seed: setup.seed,
      message: `${String(uncovered.length)} of ${String(edges.length)} edges not covered after ${String(paths.length)} of at most ${String(maxPaths)} paths: ${uncovered.join("; ")}`,
    });
  const report = {
    workflow: setup.graph.workflow,
    pathsRun: paths.length,
    totalEdges: edges.length,
    coveredEdges: edges.filter((key) => covered.has(key)),
    uncoveredEdges: uncovered,
    paths,
  };
  return { report, violations };
}

/** Fuzzes the application's workflows; see the module's comment. */
export async function fuzzWorkflowPaths<TApplication extends Class>(
  application: ApplicationClass<TApplication>,
  options: FuzzWorkflowPathsOptions = {},
): Promise<GraphFuzzReport> {
  const seed = fuzzSeedOf(options.seed);
  const maxPaths = countOption(
    "maxPathsPerWorkflow",
    options.maxPathsPerWorkflow,
    DEFAULT_MAX_PATHS,
  );
  const maxLoopVisits = countOption("maxLoopVisits", options.maxLoopVisits, 1);
  const real = new Set(options.realComponents ?? []);
  const isCoverageRequired = options.requireFullEdgeCoverage ?? real.size === 0;
  const assembled = (await TestEnvironment.of(application, { profile: options.profile })).assembled;
  const readersOf = (graph: RuntimeGraph): readonly FileReader[] =>
    fileReadersOf(assembled.workflows.filter((workflow) => workflow.graph === graph));
  const graphs = graphsOf(
    assembled.workflows.map((workflow) => workflow.graph),
    options.workflows,
  );
  const workflows: WorkflowFuzzReport[] = [];
  const violations: GraphFuzzViolation[] = [];
  for (const graph of graphs) {
    const setup = {
      ...options,
      application: application,
      graph,
      seed,
      maxLoopVisits,
      real,
      dto: options,
    };
    const fuzzed = await fuzzWorkflow(
      setup,
      maxPaths,
      isCoverageRequired,
      real.size > 0,
      readersOf(graph),
    );
    workflows.push(fuzzed.report);
    violations.push(...fuzzed.violations);
  }
  const totalPathsRun = workflows.reduce((sum, one) => sum + one.paths.length, 0);
  const report: GraphFuzzReport = { seed, totalPathsRun, workflows, violations };
  recordFuzzSummary(report);
  if (violations.length > 0 && (options.throwOnViolation ?? true))
    throw new GraphFuzzError({ violations, report });
  return report;
}
