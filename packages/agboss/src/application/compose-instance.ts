import type { BuildOptions } from "../app/app-deps.js";
import type { BuiltApp } from "../app/create-app.js";
import type { ProfileSelection } from "../config/profile-names.js";
import type { ContainerOptions } from "../components/container/container.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { AssembledApplication } from "./assemble.js";
import { dutiesOf } from "./canary.js";
import { withSettling } from "./child-settling.js";
import { composedOf } from "./composed-app.js";
import type { BuiltApplication } from "./create-app.js";
import type { sharedOf } from "./dry-run-host.js";
import { applicationIdempotencyKeysOf } from "./idempotency-key.js";
import type { lentOrOwnBase } from "./instance-base.js";
import { budgetsOf } from "./instance-budgets.js";
import type { contextsOf } from "./instance-contexts.js";
import { withBuild } from "./instance-own-build.js";
import type { InstanceSeams } from "./instance-seams.js";
import { channelsOf, experimentsOf, surfaceOf } from "./instance-surface.js";
import type * as StartWorkflows from "./start-workflows.js";

async function startWorkflowsIn(
  assembled: AssembledApplication,
  ...rest: [Parameters<typeof StartWorkflows.startWorkflows>[1], BuiltApp[]]
): Promise<void> {
  const { startWorkflows } = await lazyLoad(import("./start-workflows.js"));
  await startWorkflows(assembled, ...rest);
}

interface FinishEnv {
  readonly base: Awaited<ReturnType<typeof lentOrOwnBase>>;
  readonly container: ContainerOptions;
  readonly contexts: ReturnType<typeof contextsOf>;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly created: unknown[];
  readonly dryRun: Awaited<ReturnType<typeof sharedOf>>["dryRun"];
  readonly rebuild: BuiltApplication["rebuild"];
  readonly buildApplication: Parameters<typeof experimentsOf>[1]["build"];
}

const baseSurfaceOf = (env: FinishEnv, seams: InstanceSeams) => ({
  observer: env.base.observed.observer,
  log: env.base.pii.log,
  contexts: env.contexts,
  logs: seams.host ? undefined : env.base.pii.logs,
  dryRun: env.dryRun,
  resolvedSecrets: seams.rotation?.secrets,
});

const forkWithProfileOf = (
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
  env: FinishEnv,
) =>
  seams.host !== undefined
    ? undefined
    : async (profile: ProfileSelection) => {
        const { candidateApplicationOf } = await lazyLoad(import("./candidate-application.js"));
        const built = await candidateApplicationOf(
          { assembled, options, seams, base: env.base },
          profile,
          env.buildApplication,
        );
        return { workflows: built.workflows, close: () => built.app.close() };
      };

/** Starts workflows, builds the instance surface, and composes the final `BuiltApplication`. */
export async function finishBuiltApplication(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
  env: FinishEnv,
): Promise<BuiltApplication> {
  const { base, container, contexts, processEnv, created, rebuild, buildApplication } = env;
  const { instance, observed, own } = base;
  const { piiKey, mask, log, infrastructure } = base.pii;
  const { observer, auditLog } = observed;
  const workflows: BuiltApp[] = [];
  const commonBase = { infrastructure, created, auditLog, processEnv, build: seams.build };
  const common = withBuild(
    { ...commonBase, ...dutiesOf(options), ...own },
    withSettling(instance, { assembled, workflows, infrastructure, auditLog, log }),
  );
  const keys = applicationIdempotencyKeysOf(assembled, processEnv, seams.idempotencyTestKeys);
  const experiments = await experimentsOf(seams.host, {
    assembled,
    options,
    seams,
    base,
    build: buildApplication,
  });
  const wfParts = {
    ...common,
    ...{ contexts, observer, piiKey, experiments, onPassEnded: seams.onPassEnded },
    budgets: budgetsOf(assembled),
    ...keys,
  };
  await startWorkflowsIn(
    assembled,
    { options: { ...options, container }, parts: wfParts, mask, created },
    workflows,
  );
  const forkWithProfile = forkWithProfileOf(assembled, options, seams, env);
  const surface = surfaceOf(
    { ...common, experiments, forkWithProfile },
    baseSurfaceOf(env, seams),
    seams,
  );
  const moved = experiments?.routed(workflows) ?? workflows;
  const app = composedOf(assembled, moved, surface, channelsOf(options, seams, observed));
  const built = { ...app, assembled, workflows: moved, rebuild };
  experiments?.bind(built);
  return built;
}
