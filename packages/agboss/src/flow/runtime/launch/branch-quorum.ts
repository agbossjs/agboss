import type { CodeBound } from "../../../infrastructure/code-timeout.js";
import type { ModelReadingMask } from "../../../pii/model-boundary.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import type { Class } from "../../../components/injection.js";
import { extractRunContext } from "../../../core/run-context.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { ArbiterClass } from "../../ast.js";
import type { ExecutionLimits } from "../limits.js";
import type { ExecutionStateType } from "../state.js";
import type { ArbiterModels } from "./arbiter-call.js";
import type { ArbiterDeps } from "./arbiters.js";
import type { BranchLaunch } from "./branch-view.js";
import type { LaunchRegistry, LiveLaunch } from "./launch-registry.js";
import { pendingRecordsOf } from "./pending-records.js";
import { quorumMakerOf } from "./quorum-branch.js";
import type { BranchScheduler } from "./branch-schedule.js";
import { launchPausesOf, withdrawBranchPauses, type PauseStores } from "./withdrawn-pauses.js";

/**
 * What a branch of a quorum launch runs on (#279): its launch's entry in this process — a quorum's
 * rebuilt from the checkpoint's pending writes after a resume or a crash (S26) — and its arbiters:
 * code ones from the container (with their model when they inject one), declarative ones on their model, the execution's budgets checked before
 * every model call.
 */

/** What arbiters run on: their instances from the container, their models. */
export interface BranchArbiters {
  readonly instanceOf: (arbiter: Class) => unknown;
  readonly modelOf?: (arbiter: ArbiterClass) => ArbiterModels | undefined;
  /** How a model arbiter reads an agent's answer (#708): as that agent's own model reads it. */
  readonly readingOf?: (agent: string, state: ExecutionStateType) => ModelReadingMask | undefined;
  /** The cascade's timeout and its clock, for a code arbiter's method (#1462). */
  readonly codeBound?: CodeBound;
}

/** A branch's part of the launch deps: the registry, the arbiters, the checkpointer. */
export interface BranchQuorumDeps {
  readonly registry: LaunchRegistry;
  /** A test's schedule of the branches (#262 S33): it sets the launch's slots; none in production. */
  readonly scheduler?: BranchScheduler;
  readonly arbiters?: BranchArbiters;
  /** Where a quorum's finished branches are read back from after a resume or a crash. */
  readonly checkpointer?: BaseCheckpointSaver;
  /** The application's pauses: a failure or a decided quorum withdraws them (#267 AC10, #337). */
  readonly pauses?: PauseStores;
}

/** Where a branch's arbiters run: its launch, its view of the state, what it spent so far. */
export interface ArbiterSite {
  readonly limits: ExecutionLimits;
  readonly arbiters?: BranchArbiters;
  readonly live: LiveLaunch;
  readonly view: ExecutionStateType;
  /** The spend the branch reports besides its outcome's: a check ended by a limit or a cancel adds to it. */
  readonly services: UsageRecord[];
  readonly nodeId: string;
}

/** The arbiters of a branch's quorum, the budgets checked before each model call. */
export function arbiterDepsFor(site: ArbiterSite): ArbiterDeps {
  const { budgets } = site.limits;
  const parts = site.arbiters;
  return {
    instanceOf: parts?.instanceOf ?? ((): undefined => undefined),
    ...(parts?.modelOf === undefined ? {} : { modelOf: parts.modelOf }),
    ...(parts?.codeBound === undefined ? {} : { codeBound: parts.codeBound }),
    reading: parts?.readingOf?.(site.nodeId, site.view),
    signal: site.live.controller.signal,
    keepSpend: (usage) => {
      site.services.push(...usage);
    },
    beforeModelCall: async (spent) => {
      await budgets.refresh();
      const path = [...site.view.path, site.nodeId];
      budgets.check([...site.view.usage, ...site.services, ...spent], path);
    },
  };
}

/** The launch's entry in this process; a quorum's rebuilt from the checkpoint (#279 S26). */
export function liveLaunchOf(
  owner: BranchLaunch,
  state: ExecutionStateType,
  config: RunnableConfig | undefined,
  deps: BranchQuorumDeps,
): LiveLaunch {
  const { launchId, maxConcurrency, branches } = owner.ticket;
  const { clock } = extractRunContext(config, state.runId);
  const pending = () => pendingRecordsOf(deps.checkpointer, config, launchId);
  const pauses = launchPausesOf(deps.pauses, state, config);
  const withdraw = (): Promise<void> =>
    pauses === undefined ? Promise.resolve() : withdrawBranchPauses(pauses, branches);
  const { launch, ticket } = owner;
  const makeQuorum = quorumMakerOf({ launch, ticket, clock, pending, withdraw });
  const declared = maxConcurrency ?? Math.max(branches.length, 1);
  const size = deps.scheduler?.slotsOf(declared) ?? declared;
  return deps.registry.liveOf(launchId, size, makeQuorum);
}
