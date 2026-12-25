import { randomUUID } from "node:crypto";
import type { BuiltApp } from "../app/create-app.js";
import { executionLeasesOf } from "../app/execution-leases.js";
import type { RootRouting, RootTarget } from "../app/root-routing.js";
import { ExperimentRouter, type RoutedSubject } from "../experiments/experiment-router.js";
import { ExperimentService } from "../experiments/experiment-service.js";
import { CandidateSets } from "../experiments/candidate-sets.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { businessClockOf, leasingOf } from "../infrastructure/contracts.js";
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
import type { AnyTenantApp } from "../app/types.js";
import type { ShadowDropReason } from "../experiments/shadow-run.js";
import type { ExperimentCommands } from "../app/experiment-types.js";
import { experimentCommandsOf } from "./experiment-calls.js";
import { shadowDispatcherOf, type ShadowDispatcher } from "./shadow-dispatcher.js";
import { shadowRunnerOf, type RunShadow } from "./shadow-runner.js";
import { rememberExperiments } from "./remembered-experiments.js";
import { watchingOf } from "./experiment-watching.js";
import type { Monitored } from "../experiments/monitored.js";
import type { TimerLook } from "./pause-timers.js";
import { isCanaryOf } from "./canary.js";
import { LeftTrees } from "./left-trees.js";
import { routedWorkflows } from "./routed-workflows.js";
import { treeProfilesOf, type TreeProfiles } from "./variant-routing.js";

/** What an instance's experiments are made of. */
export interface ExperimentHost extends CandidateHost {
  readonly build: BuildApplication;
}

/** The online experiments of one application instance (#1665, ADR-0048). */
export interface InstanceExperiments extends RootRouting {
  readonly service: ExperimentService;
  /** What `app.experiments` calls. */
  readonly commands: ExperimentCommands;
  /** The workflow sets of the candidate profiles built now. */
  readonly candidates: Pick<CandidateSets<BuiltApplication>, "profiles" | "unavailable">;
  /** The workflows of the instance, each run, recovery and answer of a variant's tree made on its profile's set. */
  readonly routed: (workflows: readonly BuiltApp[]) => readonly BuiltApp[];
  /** `work` on the registry a queued child of the tree runs with: its variant's, else `own`. */
  readonly onTreeRegistry: TreeProfiles["onTreeRegistry"];
  /** The profiles of the open experiments: what the queued child of a tree may be pinned to; none when they cannot be read. */
  readonly pinnedProfiles: () => Promise<readonly string[]>;
  /** The look that monitors the experiments, for an instance that runs timers: it takes its turn from now on. */
  readonly watch: () => TimerLook;
  /** Whether this instance may go on with a tree the framework holds. */
  readonly canMove: TreeProfiles["canMove"];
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
    now: () => infrastructure.clock.now(),
    sleep: (signal) => infrastructure.clock.sleep(SWEEP_EVERY, signal),
    warn: (text) => {
      log.warn("experiment.profile-set", text);
    },
  });
}

/** What a new root runs on: the variant its experiment sends it to. */
async function targetOf(
  router: ExperimentRouter,
  log: FrameworkLog,
  subject: RoutedSubject,
): Promise<RootTarget> {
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
}

/** The service that changes the experiments of the instance's stores: a profile is checked before anything is written. */
function serviceOf(
  host: ExperimentHost,
  sets: CandidateSets<BuiltApplication>,
  now: () => Date,
  monitored: () => Promise<Monitored>,
): ExperimentService {
  const { infrastructure } = host.base.pii;
  return new ExperimentService({
    repository: infrastructure.experiments,
    now,
    newId: () => randomUUID(),
    release: (experimentId, variantId) =>
      infrastructure.rootQueue.releasePinnedBuildForExperiment(experimentId, variantId),
    validateProfiles: (profiles) => sets.validate(profiles),
    monitored,
    ttl: host.assembled.experimentRetention,
  });
}

/** The sets' part of the instance's stop. */
const stopOf = (
  sets: CandidateSets<BuiltApplication>,
  dispatcher: ShadowDispatcher,
): Pick<InstanceExperiments, "close" | "interrupt"> => ({
  close: async (deadline) => {
    await dispatcher.settled();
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
});

/** What runs the claimed shadows: on the set of their variant's profile, or on the instance's own app. */
function shadowsOf(
  host: ExperimentHost,
  sets: CandidateSets<BuiltApplication>,
  onDropped: (reason: ShadowDropReason) => void,
  own: () => AnyTenantApp | undefined,
): RunShadow {
  const { infrastructure, log } = host.base.pii;
  const leasing = leasingOf(infrastructure);
  return shadowRunnerOf({
    ...{ infrastructure, log, onDropped },
    // only shadows run on these leases (#1665): a shadow keeps no record or undoable steps
    leases: executionLeasesOf(leasing.repository, leasing.clock, {
      onLost: () => Promise.resolve(),
    }),
    onVariant: async ({ targetProfile: profile }, work) => {
      if (profile !== undefined) return sets.use(profile, (set) => work(set.app));
      const app = own();
      if (app === undefined) throw new Error("the instance is not built yet");
      return work(app);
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
  const watching = watchingOf(host, now);
  const service = serviceOf(host, sets, now, watching.monitored);
  const onDropped = (reason: ShadowDropReason): void =>
    host.base.observed.onShadowDropped?.(reason);
  const dispatcher = shadowDispatcherOf({ router, infrastructure, log, onDropped });
  let own: AnyTenantApp | undefined;
  const shadow = shadowsOf(host, sets, onDropped, () => own);
  const { ownBuild } = host.base.own;
  if (ownBuild !== undefined) ownBuild.unavailableProfiles = () => sets.refused;
  const isCanary = isCanaryOf(host.options);
  const trees = treeProfilesOf({ infrastructure, sets, log, shadow, ownBuild, isCanary });
  const leftTrees = new LeftTrees(infrastructure.clock);
  const experiments: InstanceExperiments = {
    service,
    commands: experimentCommandsOf({
      service,
      infrastructure,
      assembled: host.assembled,
      now,
      monitored: watching.monitored,
    }),
    watch: () => watching.begun(service),
    candidates: sets,
    targetOf: (subject) => targetOf(router, log, subject),
    mirrored: dispatcher.mirrored,
    onPauseOf: trees.onPauseOf,
    onTreeRegistry: trees.onTreeRegistry,
    begun: trees.begun,
    movesHere: trees.movesHere,
    canMove: trees.canMove,
    pinnedProfiles: async () => [...(await openProfilesOf(repository).catch(() => []))],
    routed: (workflows) => routedWorkflows(workflows, trees, leftTrees),
    bind: ({ app }) => {
      own = app;
      rememberExperiments(app, () => experiments);
    },
    ...stopOf(sets, dispatcher),
  };
  return experiments;
}
