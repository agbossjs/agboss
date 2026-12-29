import type {
  CreatedExperiment,
  ExperimentCommands,
  ExperimentGateVerdict,
  ExperimentStatusReport,
} from "../app/experiment-types.js";
import { AGBossError } from "../core/errors.js";
import { withinChange } from "../core/made-change.js";
import { parsedQuery } from "../experiments/create-schema.js";
import { creationWarningsOf, splitsBefore } from "../experiments/creation-warnings.js";
import { ExperimentNotFoundError } from "../experiments/errors.js";
import { isStale } from "../experiments/evaluator.js";
import type { ExperimentService } from "../experiments/experiment-service.js";
import type { Monitored } from "../experiments/monitored.js";
import type { ExperimentRecord, ExperimentVariantRecord } from "../experiments/record.js";
import { ExperimentMode, type CreateExperimentInput } from "../experiments/types.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";
import type { AssembledApplication } from "./assemble.js";
import { providerClassesOf } from "./observability-facts.js";

/** What the commands read and change, of an instance. */
export interface ExperimentCallParts {
  readonly service: ExperimentService;
  readonly infrastructure: Pick<Infrastructure, "experiments" | "rootQueue" | "reflectionRollups">;
  readonly assembled: Pick<AssembledApplication, "workflows" | "reflection">;
  readonly now: () => Date;
  readonly monitored: () => Promise<Monitored>;
}

const VERDICTS: Readonly<Record<ExperimentVariantRecord["status"], ExperimentGateVerdict>> = {
  active: "hold",
  "ready-to-promote": "promote",
  promoted: "promote",
  "aborted-by-guardrail": "rollback",
  "aborted-by-operator": "rollback",
};

/** The providers of the application that declare no `rateLimitPolicy`. */
const ungatedOf = (assembled: Pick<AssembledApplication, "workflows">): readonly string[] =>
  providerClassesOf(assembled)
    .map((cls) => modelProviderOf(cls))
    .filter((options) => options.rateLimitPolicy === undefined)
    .map((options) => options.name);

/** The most open experiments of a workflow one creation looks at, the oldest first: the ones that would take its roots. */
const OPEN_READ = 1_000;

/** The splits that take roots `created` asks for: read once it is written, so of two created at once the later one is told. */
async function olderThan(
  { experiments }: Pick<Infrastructure, "experiments">,
  created: ExperimentRecord,
): Promise<readonly ExperimentRecord[]> {
  const { workflow, tenantScope } = created;
  const listed = await experiments.list({
    ...{ workflow, statuses: ["active", "promoted"], limit: OPEN_READ },
    tenantId: tenantScope === "*" ? undefined : tenantScope,
  });
  return splitsBefore(listed, created);
}

/** The shadows of a mirror nobody compares; `undefined` where none are counted. */
async function notComparedOf(
  { infrastructure, assembled }: ExperimentCallParts,
  { mode, experimentId }: ExperimentRecord,
): Promise<ExperimentStatusReport["notCompared"]> {
  if (mode !== ExperimentMode.ShadowMirror || assembled.reflection === undefined) return undefined;
  const { notComparedShadowsOf } = await lazyLoad(import("../experiments/rollup-hours.js"));
  return notComparedShadowsOf(infrastructure.reflectionRollups, experimentId);
}

/** Creates the experiment, with what whoever creates it should know. */
async function created(
  { service, infrastructure, assembled, monitored }: ExperimentCallParts,
  input: CreateExperimentInput,
): Promise<CreatedExperiment> {
  const experiment = await service.create(input);
  const warnings = await withinChange(async () =>
    creationWarningsOf(input, {
      ungatedProviders: ungatedOf(assembled),
      monitored: await monitored(),
      older: await olderThan(infrastructure, experiment),
    }),
  );
  return { experiment, warnings };
}

/** `app.experiments` of one instance (#1665). */
export function experimentCommandsOf(parts: ExperimentCallParts): ExperimentCommands {
  const { service, infrastructure, now, monitored } = parts;
  const found = async (experimentId: string): Promise<ExperimentRecord> => {
    const record = await infrastructure.experiments.find(experimentId);
    if (record !== undefined) return record;
    throw new ExperimentNotFoundError({
      message: `[experiment.not-found] no experiment ${experimentId}`,
    });
  };
  return {
    create: (input) => created(parts, input),
    list: async (query) => infrastructure.experiments.list(parsedQuery(query)),
    status: async (experimentId) => {
      const experiment = await found(experimentId);
      const queued = await infrastructure.rootQueue.queuedOfVariants();
      return {
        experiment,
        isStale: isStale(experiment, now().getTime()),
        isMonitored: (await monitored()).monitor,
        queued: queued.filter((one) => one.experimentId === experimentId),
        notCompared: await notComparedOf(parts, experiment),
      };
    },
    reweight: async (experimentId, change) => service.reweight(experimentId, change),
    step: async (...call) => service.step(...call),
    promote: async (...call) => service.promote(...call),
    abort: async (experimentId) => service.abort(experimentId),
    abortVariant: async (experimentId, variantId) =>
      service.abortVariant(experimentId, variantId, "operator"),
    close: async (experimentId) => service.close(experimentId),
    gate: async (experimentId, variantId) => {
      const { variants } = await found(experimentId);
      const variant = variants.find((one) => one.variantId === variantId);
      if (variant === undefined)
        throw new ExperimentNotFoundError({
          message: `[experiment.not-found] no variant ${variantId}`,
        });
      return VERDICTS[variant.status];
    },
  };
}

/** The app is of no built instance (a candidate profile's own workflow set): it has no experiments of its own. */
class NoExperimentsError extends AGBossError {
  static override readonly code: string = "experiment.no-instance";
}

/** The commands `found` gives when they are called: an app is composed before its instance knows its experiments, a test's before it is built; each call runs inside `within`. */
export function forwardedCommandsOf(
  found: () => ExperimentCommands | undefined | Promise<ExperimentCommands | undefined>,
  within: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
): ExperimentCommands {
  const on = <T>(call: (commands: ExperimentCommands) => Promise<T>): Promise<T> =>
    within(async () => {
      const commands = await found();
      if (commands === undefined)
        throw new NoExperimentsError(
          "this app runs a variant of an experiment: ask the instance's",
        );
      return call(commands);
    });
  return {
    create: (input) => on((to) => to.create(input)),
    list: (query) => on((to) => to.list(query)),
    status: (experimentId) => on((to) => to.status(experimentId)),
    reweight: (experimentId, change) => on((to) => to.reweight(experimentId, change)),
    step: (...call) => on((to) => to.step(...call)),
    promote: (...call) => on((to) => to.promote(...call)),
    abort: (experimentId) => on((to) => to.abort(experimentId)),
    abortVariant: (...call) => on((to) => to.abortVariant(...call)),
    close: (experimentId) => on((to) => to.close(experimentId)),
    gate: (...call) => on((to) => to.gate(...call)),
  };
}
