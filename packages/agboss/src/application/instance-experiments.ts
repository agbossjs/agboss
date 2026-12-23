import { randomUUID } from "node:crypto";
import type { BuiltApp } from "../app/create-app.js";
import type { RootRouting } from "../app/root-routing.js";
import { ExperimentRouter } from "../experiments/experiment-router.js";
import { ExperimentService } from "../experiments/experiment-service.js";
import { CandidateSets } from "../experiments/candidate-sets.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { businessClockOf } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { SWEEP_EVERY } from "../infrastructure/recovery.js";
import type { ApplicationStoppingError } from "../core/errors.js";
import {
  candidateApplicationOf,
  candidateOf,
  type BuildApplication,
  type CandidateHost,
} from "./candidate-application.js";
import type { BuiltApplication } from "./create-app.js";
import { openProfilesOf } from "./experiment-profiles.js";
import { rememberExperiments } from "./remembered-experiments.js";
import { routedWorkflows, treeProfilesOf, type TreeProfiles } from "./variant-routing.js";

/** What an instance's experiments are made of. */
export interface ExperimentHost extends CandidateHost {
  readonly build: BuildApplication;
}

/** The online experiments of one application instance (#1665, ADR-0048). */
export interface InstanceExperiments extends RootRouting {
  readonly service: ExperimentService;
  /** The workflow sets of the candidate profiles built now. */
  readonly candidates: Pick<CandidateSets<BuiltApplication>, "profiles">;
  /** The workflows of the instance, each run, recovery and answer of a variant's tree made on its profile's set. */
  readonly routed: (workflows: readonly BuiltApp[]) => readonly BuiltApp[];
  /** `work` on the registry a queued child of the tree runs with: its variant's, else `own`. */
  readonly onTreeRegistry: TreeProfiles["onTreeRegistry"];
  /** The instance is built: its app is known by its experiments from now on. */
  readonly bind: (built: Pick<BuiltApplication, "app">) => void;
  /** The instance starts its stop: no execution begins on a set; resolves once every set closed after the last one on it. */
  readonly close: (deadline: AbortSignal) => Promise<void>;
  /** The instance interrupts its executions, those of the sets among them. */
  readonly interrupt: (reason: ApplicationStoppingError) => void;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The sets of the candidate profiles of an instance. */
function candidateSetsOf(
  host: ExperimentHost,
  infrastructure: Infrastructure,
  log: FrameworkLog,
): CandidateSets<BuiltApplication> {
  return new CandidateSets({
    check: async (profile) => {
      await candidateOf(host, profile);
    },
    build: (profile) => candidateApplicationOf(host, profile, host.build),
    close: (set) => set.app.close(),
    inUse: () => openProfilesOf(infrastructure.experiments),
    sleep: (signal) => infrastructure.clock.sleep(SWEEP_EVERY, signal),
    warn: (text) => {
      log.warn("experiment.profile-set", text);
    },
  });
}

/** The experiments of the instance `host` is. */
export function instanceExperimentsOf(host: ExperimentHost): InstanceExperiments {
  const { infrastructure, log } = host.base.pii;
  const business = businessClockOf(infrastructure);
  const now = () => business.now();
  const repository = infrastructure.experiments;
  const sets = candidateSetsOf(host, infrastructure, log);
  const router = new ExperimentRouter({ repository, now });
  const service = new ExperimentService({
    repository,
    now,
    newId: () => randomUUID(),
    release: (experimentId, variantId) =>
      infrastructure.rootQueue.releasePinnedBuildForExperiment(experimentId, variantId),
    validateProfiles: (profiles) => sets.validate(profiles),
    ttl: host.assembled.experimentRetention,
  });
  const trees = treeProfilesOf({ infrastructure, sets, log });
  const experiments: InstanceExperiments = {
    service,
    candidates: sets,
    targetOf: async (subject) => {
      try {
        const assigned = await router.assign(subject);
        if (assigned === undefined) return {};
        const { experimentId, variantId, profile, buildId } = assigned;
        return { experimentId, variantId, targetProfile: profile, targetBuildId: buildId };
      } catch (error) {
        // an experiment never stops the traffic it is of
        log.warn(
          "experiment.not-routed",
          `the experiments of ${subject.workflow} could not be read, the root runs on control: ${messageOf(error)}`,
          { executionId: subject.executionId, tenantId: subject.tenantId },
        );
        return {};
      }
    },
    onPauseOf: trees.onPauseOf,
    onTreeRegistry: trees.onTreeRegistry,
    routed: (workflows) => routedWorkflows(workflows, trees),
    bind: ({ app }) => {
      rememberExperiments(app, () => experiments);
    },
    close: async (deadline) => {
      const refused = sets.each((set) => {
        for (const workflow of set.workflows) workflow.refuse(deadline);
      });
      await Promise.all([refused, sets.close()]);
    },
    interrupt: (reason) => {
      void sets.each((set) => {
        for (const workflow of set.workflows) workflow.interrupt(reason);
      });
    },
  };
  return experiments;
}
