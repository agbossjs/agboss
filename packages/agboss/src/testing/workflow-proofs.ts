import type { Class } from "../components/injection.js";
import type { ProfileSelection } from "../config/profile-names.js";
import { verifyWorkflowRecovery, type WorkflowRecoveryRun } from "./chaos/workflow-recovery.js";
import { defined } from "./defined.js";
import { detachedApplicationOf, newDetachment } from "./detached-application.js";
import { detachedPartsOf, type DetachedParts } from "./detached-workflow.js";
import { TestEnvironment } from "./environment.js";
import { fuzzSummaryOf, type FuzzSummary } from "./fuzz/fuzz-summary.js";
import { fuzzSeedOf } from "./fuzz/fuzz-rng.js";
import { fuzzWorkflowPaths } from "./fuzz/fuzz-workflow-paths.js";

/**
 * The `$0` proofs of a workflow that has no test yet (#1625): `agboss test <workflow> --fuzz | --chaos` runs them on the
 * loaded application, with no test runner. As in a test: the `test` profile unless another is given, models scripted, `fetch` and `node:http(s)`
 * blocked. Unlike in a test, no store the application lists is used, whatever names it: `detached-application.ts`. Loaded by the CLI alone, on the call (`@agboss/core/internal`'s `workflowProofs`).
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
  profile?: ProfileSelection,
): Promise<Class | undefined> {
  const { assembled } = await TestEnvironment.of(detachedApplicationOf(application), { profile });
  const found = assembled.workflows
    .map((one) => one.graph)
    .filter((graph) => graph.type.name === named.className);
  return (found.find((graph) => graph.workflow === named.name) ?? found[0])?.type;
}

/** Every workflow the application runs, the child workflows it launches too. */
export async function workflowsOf(
  application: Class,
  profile?: ProfileSelection,
): Promise<readonly { readonly name: string; readonly type: Class }[]> {
  const { assembled } = await TestEnvironment.of(detachedApplicationOf(application), { profile });
  return assembled.workflows.map(({ graph }) => ({ name: graph.workflow, type: graph.type }));
}

/** The application without its stores, refused when one of them cannot be replaced; nothing is constructed yet. */
async function detached(
  application: Class,
  workflow: Class,
  profile: ProfileSelection | undefined,
): Promise<Omit<DetachedParts, "storage"> & { readonly application: Class }> {
  const detachment = newDetachment();
  const bare = detachedApplicationOf(application, undefined, detachment);
  const { assembled } = await TestEnvironment.of(bare, { only: [workflow], profile });
  const { storage, ...parts } = detachedPartsOf(assembled, detachment);
  return {
    application: storage === undefined ? bare : detachedApplicationOf(application, storage),
    ...parts,
  };
}

/** `fuzzWorkflowPaths` of one workflow: its violations are in the summary, never thrown. */
export async function fuzzWorkflow(
  application: Class,
  workflow: Class,
  seed?: number,
  profile?: ProfileSelection,
): Promise<WorkflowFuzzRun> {
  const own = await detached(application, workflow, profile);
  const report = await fuzzWorkflowPaths(own.application, {
    services: own.services,
    profile,
    workflows: [workflow],
    throwOnViolation: false,
    seed: fuzzSeedOf(seed),
  });
  // one workflow asked for, one reported
  return { workflow: defined(report.workflows[0]).workflow, ...fuzzSummaryOf(report) };
}

/** Every start of one workflow verified: its violations are in the summaries, never thrown. */
export async function recoverWorkflow(
  application: Class,
  workflow: Class,
  seed?: number,
  profile?: ProfileSelection,
): Promise<readonly WorkflowRecoveryRun[]> {
  const own = await detached(application, workflow, profile);
  const test = { profile, services: own.services };
  return verifyWorkflowRecovery(own.application, workflow, seed, test, own.hasSeams);
}

/** What the module gives the CLI. */
export interface WorkflowProofs {
  readonly workflowsOf: typeof workflowsOf;
  readonly workflowClassOf: typeof workflowClassOf;
  readonly fuzzWorkflow: typeof fuzzWorkflow;
  readonly verifyWorkflowRecovery: typeof recoverWorkflow;
}

export const proofs: WorkflowProofs = {
  workflowsOf,
  workflowClassOf,
  fuzzWorkflow,
  verifyWorkflowRecovery: recoverWorkflow,
};
