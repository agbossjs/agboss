import type { AssembledApplication } from "../application/assemble.js";
import type { DescribedAllowance } from "./allowances.js";
import type { ImplementationReason } from "../application/implementations.js";
import type { ResolvedModelUse } from "../models/resolution.js";
import { resolvedModelUsesOf } from "../models/resolution.js";
import type { StepsRange } from "../flow/analyse/steps.js";
import { stepsRangeOf } from "../flow/analyse/steps.js";
import { flowLines } from "../flow/print.js";
import { childSourcesIn, configSnapshot, type ChildSnapshotSources } from "../run/versions.js";
import { shortVersion, versionOf } from "../turns/index.js";
import { isMcpFacade } from "../tools/index.js";
import { resolveTools, type AssembledWorkflow } from "../workflow.js";
import {
  describedApplicationOf,
  type DescribedBudget,
  type DescribedExecutionBudget,
  type DescribedPauseListener,
} from "./application.js";
import type { DescribedSchedule } from "./schedules.js";
import { type DescribedModelProvider } from "./model-providers.js";
import type { DescribedStorage } from "../storage/storage-assembly.js";
import { describedChannelsOf, type DescribedChannel } from "./channels.js";
import { contractsOf } from "./contracts.js";
import type { ApplicationContracts } from "./contracts-types.js";
import { describeServices } from "./describe-workflow.js";
import { childLines, inputLines } from "./inputs.js";
import { describedLimitsOf, type DescribedLimits } from "./limits.js";
import { resumeContractOf, resumeSnapshotOf } from "../resume/resume-contracts.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  snapshotHashOf,
  type WorkflowResumeContract,
} from "../resume/resume-snapshot.js";
import { describedPiiPoliciesOf, type DescribedPiiPolicy } from "./pii-policies.js";
import { workflowSnapshotOf, type WorkflowSnapshot } from "./snapshot.js";
import { describedTreeOf, type DescribedWorkflowTree } from "./tree.js";

/**
 * `agboss describe --json` as typed data (#268 AC4, #1324): the application and each of its
 * workflows, read from the decorators only — no key, no network. The CLI prints them; code reads
 * them through `describeApplicationData` of `@agboss/core/describe`.
 */

/** A contract and the class that implements it in the application, and why. */
export interface DescribedImplementation {
  readonly contract: string;
  readonly implementation: string;
  readonly reason: ImplementationReason;
}

/** The application as data: its infrastructure, model providers, budgets, tree, channels, contracts. */
export interface DescribedApplication {
  readonly name: string;
  readonly version: string;
  /** Every workflow it runs: the listed ones, then the children they launch. */
  readonly workflows: readonly string[];
  readonly implementations: readonly DescribedImplementation[];
  /** `@Application({ storage })`: each storage component with its driver; absent = none declared. */
  readonly storage?: readonly DescribedStorage[];
  readonly modelProviders: readonly DescribedModelProvider[];
  readonly budgets: readonly DescribedBudget[];
  readonly executionBudgets: readonly DescribedExecutionBudget[];
  readonly observers: readonly string[];
  /** What each component allows (`@AllowInProcessState`, `@AllowAmbientEffects`), sorted by component (#1460). */
  readonly allowances: readonly DescribedAllowance[];
  readonly pauseListeners: readonly DescribedPauseListener[];
  /** Its `@Schedule`s as the profiles leave them (#1615); absent = none. Their next instants are in the text only: this data is the same whenever it is read. */
  readonly schedules?: readonly DescribedSchedule[];
  readonly warnings: readonly string[];
  /** The name of its default calendar for working time; absent = none. */
  readonly workingCalendar?: string;
  /** The instance's cap on steps (#332); `null` when the application sets none. */
  readonly maxConcurrentSteps: number | null;
  /** The workflows it lists, each with its children. */
  readonly tree: readonly DescribedWorkflowTree[];
  readonly channels: readonly DescribedChannel[];
  /** What it exports and consumes, each DTO with its `schemaHash` (#398: `check --against`). */
  readonly contracts: ApplicationContracts;
}

/** A tool of a described workflow: a local one, or one of an MCP server. */
export interface DescribedTool {
  readonly name: string;
  readonly description: string;
  readonly kind: "local" | "mcp";
  /** The MCP server it belongs to (`kind: "mcp"`). */
  readonly server?: string;
  /** The pause target it waits on (a `@ToolApproval`'s name). */
  readonly approval?: string;
  /** The sibling tools its model should prefer, each with when (#1527). */
  readonly preferInstead?: readonly DescribedToolLink[];
  /** Its own words per top-level input field (#1527). */
  readonly parameterPrompts?: Readonly<Record<string, string>>;
}

/** A `preferInstead` link of a described tool (#1527): the sibling's name and when to prefer it. */
export interface DescribedToolLink {
  readonly tool: string;
  readonly when: string;
}

/** A router of a described workflow. */
export interface DescribedRouter {
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly maxVisits?: number;
}

/** An agent of a described workflow. */
export interface DescribedAgent {
  readonly name: string;
  readonly model: string;
  readonly description: string;
  readonly tools: readonly string[];
  /** The names of its knowledge bases. */
  readonly rag: readonly string[];
}

/** One workflow at a glance as data, with its declarative snapshot (#268 S93). */
export interface DescribedWorkflow extends WorkflowSnapshot {
  readonly name: string;
  readonly version: string;
  /** The profile it is assembled with (`base` = none). */
  readonly profile: string;
  /** The short form of `configHash`. */
  readonly config: string;
  readonly piiPolicies: readonly DescribedPiiPolicy[];
  readonly flow: readonly string[];
  readonly inputs: readonly string[];
  /** The start each edge into a child workflow enters through (#263). */
  readonly children: readonly string[];
  readonly routers: readonly DescribedRouter[];
  readonly agents: readonly DescribedAgent[];
  /** The provider each model resolves to. */
  readonly models: readonly ResolvedModelUse[];
  readonly tools: readonly DescribedTool[];
  readonly unassignedTools: readonly string[];
  readonly limits: DescribedLimits;
  readonly steps: StepsRange;
  /** What a later build needs to know to continue an execution resting here, in six channels (#1465, ADR-0043). */
  readonly resumeContracts: WorkflowResumeContract;
}

/** The application and every workflow in the order it runs them. */
export interface DescribedApplicationData {
  /** The format of `resumeContracts` (#1465): a build reads its own and every lower one, and leaves a higher one to a newer build. */
  readonly snapshotFormatVersion: 2;
  /** The hash of the resume snapshot (the contracts of every workflow): equal while no compatibility fact changed, whatever a prompt says. */
  readonly snapshotHash: string;
  readonly application: DescribedApplication;
  readonly workflows: readonly DescribedWorkflow[];
}

/** The application as data (`describe --json`'s `application`). */
export function applicationDataOf(assembled: AssembledApplication): DescribedApplication {
  const described = describedApplicationOf(assembled);
  return {
    ...described,
    maxConcurrentSteps: described.maxConcurrentSteps ?? null,
    implementations: described.implementations.map((choice) => ({
      contract: choice.contract.name,
      implementation: choice.implementation.name,
      reason: choice.reason,
    })),
    tree: describedTreeOf(assembled).workflows,
    channels: describedChannelsOf(assembled),
    contracts: contractsOf(assembled),
  };
}

/** One workflow at a glance, as data, without its resume contract (the same facts as its text). */
function workflowFactsOf(
  bundle: AssembledWorkflow,
  profile: string,
  children: ChildSnapshotSources | undefined,
): Omit<DescribedWorkflow, "resumeContracts"> {
  const c = bundle.config;
  const services = describeServices;
  const tools = resolveTools(bundle, services).map((tool): DescribedTool => ({
    name: tool.name,
    description: tool.description,
    kind: isMcpFacade(tool) ? "mcp" : "local",
    ...(isMcpFacade(tool) ? { server: tool.mcp.server } : {}),
    ...(tool.approval === undefined ? {} : { approval: tool.approval }),
    ...(tool.preferInstead === undefined ? {} : { preferInstead: tool.preferInstead }),
    ...(tool.parameterPrompts === undefined ? {} : { parameterPrompts: tool.parameterPrompts }),
  }));
  const assigned = new Set(Object.values(c.agents).flatMap((agent) => agent.tools ?? []));
  return {
    name: c.name,
    version: c.version,
    profile,
    config: shortVersion(versionOf(configSnapshot(bundle, children))),
    piiPolicies: describedPiiPoliciesOf(bundle),
    flow: flowLines(bundle.graph.flow),
    inputs: inputLines(bundle.graph.analysis),
    children: childLines(bundle.graph.analysis),
    routers: bundle.routers.map((router) => ({
      name: router.name,
      model: router.model,
      description: router.description,
      ...(router.maxVisits === undefined ? {} : { maxVisits: router.maxVisits }),
    })),
    agents: Object.entries(c.agents).map(([name, agent]) => ({
      name,
      model: agent.model,
      description: agent.description,
      tools: agent.tools ?? [],
      rag: (agent.rag ?? []).map((kb) => kb.name),
    })),
    models: resolvedModelUsesOf(bundle),
    tools,
    unassignedTools: tools.map((tool) => tool.name).filter((name) => !assigned.has(name)),
    limits: describedLimitsOf(bundle),
    steps: stepsRangeOf(bundle.graph.analysis.graph),
    ...workflowSnapshotOf(bundle, services, children),
  };
}

/** One workflow at a glance, as data (the same facts as its text), with its resume contract. */
export function workflowDataOf(
  bundle: AssembledWorkflow,
  profile: string,
  children: ChildSnapshotSources | undefined,
  assembled: Pick<AssembledApplication, "tenantContext" | "executionContext">,
): DescribedWorkflow {
  const facts = workflowFactsOf(bundle, profile, children);
  return {
    ...facts,
    resumeContracts: resumeContractOf(bundle, facts, assembled),
  };
}

/** The application and every workflow as data, with the resume snapshot's format and hash. */
export function describedDataOf(
  assembled: AssembledApplication,
  profile: string,
): DescribedApplicationData {
  const children = childSourcesIn(assembled.workflows);
  const workflows = assembled.workflows.map((workflow) =>
    workflowDataOf(workflow, profile, children, assembled),
  );
  const snapshot = resumeSnapshotOf(assembled.name, workflows);
  return {
    snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
    snapshotHash: snapshotHashOf(snapshot),
    application: applicationDataOf(assembled),
    workflows,
  };
}
