import type { BuildOptions } from "../app/app-deps.js";
import { dutiesOf } from "./canary.js";
import type { StoreBounds } from "../app/store-bounds.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { targetOf } from "../app/store-call-bound.js";
import type { ApplicationContainer, ContainerOptions } from "../components/container/container.js";
import type { Class } from "../components/injection.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { LogPipeline } from "../logging/log-pipeline.js";
import { resolveInfrastructure } from "./application-container.js";
import type { AssembledApplication } from "./assemble.js";
import { buildPartsOf } from "./instance-own-build.js";
import { instancePiiOf } from "./instance-pii.js";
import type { InstanceSeams } from "./instance-seams.js";
import type * as InstanceSteps from "./instance-steps.js";
import { gatedInfrastructure } from "./lease-gate.js";
import { logSinkOf } from "./log-sink.js";
import { observersOf } from "./observers.js";

/** What the parts of an instance that its workflows share are made from. */
export interface InstanceBaseSources {
  readonly shared: ApplicationContainer;
  readonly container: ContainerOptions;
  readonly onCreate: (instance: unknown) => void;
  readonly created: unknown[];
  readonly clock: Clock;
  readonly contexts: RuntimeContexts;
  readonly processEnv: NodeJS.ProcessEnv;
}

/**
 * What the workflows of an instance run on: its stores, its log and PII key, its observers, its build and its step slots. The
 * workflow set of a candidate profile (#1665) runs on its host's: it is no second instance.
 */
export interface InstanceBase {
  /** The stores as the container made them: neither gated nor sealed. */
  readonly resolved: Infrastructure;
  readonly bounds: StoreBounds | undefined;
  readonly pii: ReturnType<typeof instancePiiOf>;
  /** What a component injecting the instance's `Logger` gets: masked, through the log pipeline. */
  readonly maskedLogger: unknown;
  readonly instance: InstanceSteps.SharedInstanceParts;
  readonly observed: Awaited<ReturnType<typeof observersOf>>;
  readonly own: Awaited<ReturnType<typeof buildPartsOf>>;
}

/** The instance's step slots and running step bodies (#332, #367), loaded with the instance. */
const instancePartsOf = async (
  ...args: Parameters<typeof InstanceSteps.instancePartsOf>
): Promise<InstanceSteps.SharedInstanceParts> =>
  (await lazyLoad(import("./instance-steps.js"))).instancePartsOf(...args);

/** The base an application is built on: the one its host lends it (#1665), else one of its own. */
export const lentOrOwnBase = async (
  ...args: Parameters<typeof instanceBaseOf>
): Promise<InstanceBase> => args[2].host ?? (await instanceBaseOf(...args));

/** The base of an instance of its own. */
export async function instanceBaseOf(
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
  sources: InstanceBaseSources,
): Promise<InstanceBase> {
  const { build } = seams;
  const { shared, onCreate, created, clock, contexts, processEnv } = sources;
  const container = { ...sources.container, onCreate };
  const resolved = resolveInfrastructure(shared, container);
  const gated = gatedInfrastructure(resolved, seams.leaseGate);
  const pii = instancePiiOf(assembled, {
    ...{ shared, processEnv, seams, contexts, clock, infrastructure: gated, build, container },
    otel: await logSinkOf(options),
  });
  const { log, mask, infrastructure } = pii;
  seams.rotation?.attach(log);
  const stores = { ...infrastructure, outages: shared.bounds?.outages };
  const instance = await instancePartsOf(assembled, clock, log, stores, contexts, seams);
  const seen = { assembled, shared, log, seams, mask, created, instance, infrastructure, build };
  const observed = await observersOf(seen, container, options);
  const own = await buildPartsOf(assembled, observed, {
    ...{ build, infrastructure, log, contexts, clock, ...dutiesOf(options) },
    registers: seams.registersBuild,
    notices: instance.notices,
  });
  const maskedLogger = shared.instances.get(resolved.logger.constructor as Class);
  return { resolved, bounds: shared.bounds, pii, maskedLogger, instance, observed, own };
}

/** What an infrastructure has that is no store: the set of a candidate is given the instance's clocks and makes ids of its own. */
const NO_STORES: ReadonlySet<string> = new Set(["clock", "businessClock", "idGenerator"]);

/** The stores of `base` and what its components log through, by class: what a container over the same instance reuses. */
export function reusedOf(base: InstanceBase): ReadonlyMap<Class, unknown> {
  const { logger, ...parts } = base.resolved;
  const reused = Object.entries(parts)
    .filter(([name]) => !NO_STORES.has(name))
    .map(([, store]) => targetOf(store instanceof OrderedCheckpointSaver ? store.saver : store));
  return new Map<Class, unknown>([
    ...reused.map((store): [Class, unknown] => [store.constructor as Class, store]),
    [logger.constructor as Class, base.maskedLogger],
    [LogPipeline, base.pii.logs],
  ]);
}
