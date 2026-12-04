import { ComponentKind, type Class } from "@agboss/core";
import { evalSuiteOf, ItemState, loadEvalSuites, type FoundEvalSuite } from "@agboss/core/internal";
import { assembleApplication, loadCliApplication } from "../../cli/cli-application.js";
import { flagOption, loadOptions, textOption, type CommandContext } from "../../cli/context.js";
import { CliError, usageError } from "../../cli/errors.js";
import { analyse, projectHasBaseline, type Analysis } from "../approve-analysis.js";
import { draftsOf } from "../review-list.js";
import { reachableWorkflows } from "./graph.js";
import {
  CaseCoverageState,
  type CoverageCase,
  type CoverageSuite,
  type GraphWorkflow,
} from "./model.js";

/** What coverage is computed over (#867): the workflow graph, the suites and the state of every case, read from the project at $0. */

const COMMAND = "eval coverage";

/** The nodes a coverage report is about: those with behaviour of their own. */
const COVERED: ReadonlySet<string> = new Set([
  ComponentKind.Agent,
  ComponentKind.Router,
  ComponentKind.Action,
  ComponentKind.ExternalTask,
]);

const STATE_OF: Readonly<Record<ItemState, CaseCoverageState>> = {
  [ItemState.Draft]: CaseCoverageState.Draft,
  [ItemState.Approved]: CaseCoverageState.Approved,
  [ItemState.Stale]: CaseCoverageState.Stale,
  [ItemState.Retired]: CaseCoverageState.Retired,
  [ItemState.Orphaned]: CaseCoverageState.Held,
  [ItemState.Forked]: CaseCoverageState.Held,
};

/** The graph of every workflow the application runs, and the node each component class is. */
export interface GraphRead {
  readonly workflows: readonly GraphWorkflow[];
  readonly nameOf: ReadonlyMap<Class, string>;
}

/** What `eval coverage` is asked about. */
export interface Selection {
  readonly mode: "all" | "suite" | "workflow";
  readonly name?: string;
}

/** `--suite <name> | --workflow <name> | --all`: at most one, and `--all` when none. */
export function selectionOf(context: CommandContext): Selection {
  const suite = textOption(context.values, "suite");
  const workflow = textOption(context.values, "workflow");
  const all = flagOption(context.values, "all");
  if ([suite !== undefined, workflow !== undefined, all].filter(Boolean).length > 1)
    throw usageError(COMMAND, "usage.option-value", "--suite, --workflow and --all are exclusive");
  if (suite !== undefined) return { mode: "suite", name: suite };
  if (workflow !== undefined) return { mode: "workflow", name: workflow };
  return { mode: "all" };
}

/** The graphs of the application's workflows: only the nodes with behaviour of their own, a router with the nodes it routes to. */
export async function graphOf(
  context: CommandContext,
  loaded: Awaited<ReturnType<typeof loadCliApplication>>,
): Promise<GraphRead> {
  const assembled = await assembleApplication(
    context,
    loaded,
    textOption(context.values, "profile"),
    {
      withoutSecrets: true,
    },
  );
  const nameOf = new Map<Class, string>();
  const workflows = assembled.workflows.map((workflow): GraphWorkflow => {
    const nodes = [...workflow.graph.nodes.values()].filter((node) => COVERED.has(node.kind));
    for (const node of nodes) nameOf.set(node.component, node.id);
    return {
      name: workflow.config.name,
      children: [...workflow.graph.nodes.values()]
        .filter((node) => node.kind === ComponentKind.Workflow)
        .map((node) => node.id),
      nodes: nodes.map((node) => ({
        name: node.id,
        kind: node.kind,
        routes: [...node.exits.routes.keys()],
      })),
    };
  });
  return { workflows, nameOf };
}

/** A case's state for coverage: before the project's first baseline an unsigned hand-written case counts (Day 0), with a notice. */
function caseOf(
  found: { readonly name: string; readonly routes: readonly string[] },
  analysis: Analysis,
  suite: string,
  hasBaseline: boolean,
): CoverageCase {
  const status = analysis.statuses.find((one) => one.itemId === `case:${suite}/${found.name}`);
  const state = status === undefined ? CaseCoverageState.Held : STATE_OF[status.state];
  const isUnsigned = state === CaseCoverageState.Draft && !hasBaseline;
  return {
    name: found.name,
    state: isUnsigned ? CaseCoverageState.Approved : state,
    ...(isUnsigned ? { isUnsigned: true } : {}),
    ...(found.routes.length === 0 ? {} : { specifiesBranches: found.routes }),
  };
}

/** The suites of the application as coverage reads them: each case with its state in the ledger. */
export function suitesOf(
  found: readonly FoundEvalSuite[],
  graph: GraphRead,
  analysis: Analysis,
  context: { readonly starts: ReadonlyMap<Class, string>; readonly hasBaseline: boolean },
): readonly CoverageSuite[] {
  const drafts = new Map(draftsOf(analysis.suiteFiles).map((one) => [one.suite, one]));
  return found.flatMap((one): CoverageSuite[] => {
    const meta = evalSuiteOf(one.suite);
    if (meta === undefined) return [];
    const target = meta.target === undefined ? undefined : graph.nameOf.get(meta.target);
    const listing = drafts.get(one.name);
    const workflow = meta.start === undefined ? undefined : context.starts.get(meta.start);
    return [
      {
        name: one.name,
        kind: meta.target === undefined ? "workflow" : "node",
        ...(workflow === undefined ? {} : { workflow }),
        ...(target === undefined ? {} : { target }),
        cases: meta.cases.map((written) =>
          caseOf(
            {
              name: written.name,
              routes: specifiedRoutes(written.expected?.route, { graph, target, workflow }),
            },
            analysis,
            one.name,
            context.hasBaseline,
          ),
        ),
        ...(listing === undefined || listing.problem !== undefined
          ? {}
          : { draftFile: { drafts: listing.drafts, unresolved: listing.unresolved } }),
      },
    ];
  });
}

/**
 * The branches a case's `expected.route` specifies (#867, decision 130): `<router>><chosen>` of the router a suite of one
 * node targets; for a suite of a workflow every router of that workflow, and of the child workflows it reaches, that
 * routes to the chosen node.
 */
function specifiedRoutes(
  route: Class | undefined,
  where: {
    readonly graph: GraphRead;
    readonly target: string | undefined;
    readonly workflow: string | undefined;
  },
): readonly string[] {
  const chosen = route === undefined ? undefined : where.graph.nameOf.get(route);
  if (chosen === undefined) return [];
  if (where.target !== undefined) return [`${where.target}>${chosen}`];
  if (where.workflow === undefined) return [];
  const within = reachableWorkflows(where.graph.workflows, where.workflow);
  return where.graph.workflows
    .filter((one) => within.has(one.name))
    .flatMap((one) => one.nodes)
    .filter((node) => node.routes.includes(chosen))
    .map((node) => `${node.name}>${chosen}`);
}

/** Everything coverage reads of the project. */
export interface ProjectRead {
  readonly workflows: readonly GraphWorkflow[];
  readonly suites: readonly CoverageSuite[];
}

/** Reads the project: its graph, its suites and the ledger's verdict on every case. */
export async function projectOf(
  context: CommandContext,
  selection: Selection,
): Promise<ProjectRead> {
  const loaded = await loadCliApplication(context);
  const graph = await graphOf(context, loaded);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  if (selection.mode === "suite" && !found.some((one) => one.name === selection.name))
    throw new CliError(
      "usage",
      "eval.unknown-suite",
      `no eval suite named "${selection.name ?? ""}" — its suites (eval-suites/*.eval-suite.ts): ${found.map((one) => one.name).join(", ") || "none"}`,
    );
  if (selection.mode === "workflow" && !graph.workflows.some((one) => one.name === selection.name))
    throw usageError(
      COMMAND,
      "usage.option-value",
      `no workflow named "${selection.name ?? ""}": the application's are ${graph.workflows.map((one) => one.name).join(", ") || "none"}`,
    );
  const analysis = await analyse(context, COMMAND);
  const starts = new Map(loaded.starts.map((one) => [one.component, one.workflow]));
  return {
    workflows: graph.workflows,
    suites: suitesOf(found, graph, analysis, {
      starts,
      hasBaseline: projectHasBaseline(context, COMMAND),
    }),
  };
}
