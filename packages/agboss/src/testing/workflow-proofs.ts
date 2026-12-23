import type { Class } from "../components/injection.js";
import { verifyWorkflowRecovery } from "./chaos/workflow-recovery.js";
import { defined } from "./defined.js";
import { TestEnvironment } from "./environment.js";
import { fuzzSummaryOf, type FuzzSummary } from "./fuzz/fuzz-summary.js";
import { fuzzWorkflowPaths } from "./fuzz/fuzz-workflow-paths.js";

/**
 * The `$0` proofs of a workflow that has no test yet (#1625): `agboss test <workflow> --fuzz | --chaos` runs them on the
 * loaded application itself, with no test runner. As in a test: the `test` profile, in-memory defaults, the network
 * blocked. Loaded by the CLI alone, on the call (`@agboss/core/internal`'s `workflowProofs`).
 */

export type { WorkflowRecoveryRun } from "./chaos/workflow-recovery.js";

/** How a command names a workflow: its class, and its `name` when two classes of the application are called the same. */
export interface WorkflowNamed {
  readonly className: string;
  readonly name: string;
}

/** One workflow's fuzz run. */
export interface WorkflowFuzzRun extends FuzzSummary {
  readonly workflow: string;
}

/** The class of the workflow `named` names; undefined when the application runs none. */
export async function workflowClassOf(
  application: Class,
  named: WorkflowNamed,
): Promise<Class | undefined> {
  const { assembled } = await TestEnvironment.of(application);
  const found = assembled.workflows
    .map((one) => one.graph)
    .filter((graph) => graph.type.name === named.className);
  return (found.find((graph) => graph.workflow === named.name) ?? found[0])?.type;
}

/** `fuzzWorkflowPaths` of one workflow: its violations are in the summary, never thrown. */
export async function fuzzWorkflow(
  application: Class,
  workflow: Class,
  seed?: number,
): Promise<WorkflowFuzzRun> {
  const report = await fuzzWorkflowPaths(application, {
    workflows: [workflow],
    throwOnViolation: false,
    ...(seed === undefined ? {} : { seed }),
  });
  // one workflow asked for, one reported
  return { workflow: defined(report.workflows[0]).workflow, ...fuzzSummaryOf(report) };
}

/** What the module gives the CLI. */
export interface WorkflowProofs {
  readonly workflowClassOf: typeof workflowClassOf;
  readonly fuzzWorkflow: typeof fuzzWorkflow;
  readonly verifyWorkflowRecovery: typeof verifyWorkflowRecovery;
}

export const proofs: WorkflowProofs = { workflowClassOf, fuzzWorkflow, verifyWorkflowRecovery };
