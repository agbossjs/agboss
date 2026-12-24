import type { ApplicationContainer, ContainerOptions } from "../components/container/container.js";
import type { Class } from "../components/injection.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import {
  frameworkLogOf,
  withLateWrite,
  type FrameworkLog,
  type Logger,
} from "../infrastructure/logger.js";
import type { Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { maskedLoggerOf, viewOfLogger } from "../pii/masked-logger.js";
import { LogPipeline } from "../logging/log-pipeline.js";
import { keyedInfrastructureOf } from "./actor-keyring.js";
import type { OtelLogSink } from "../logging/otel-logs.js";
import type { StartedBuild } from "../manifest/build-status.js";
import {
  applicationPiiKeyOf,
  applicationPiiMaskOf,
  type ApplicationPiiKey,
  type ApplicationPiiMask,
} from "./application-pii.js";
import { maskFailedOn } from "../pii/mask-failed-log.js";
import { summaryKeyOf } from "../pii/key-hierarchy.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";

/** What an instance's PII key, mask and log are made from. */
export interface InstancePiiSources {
  readonly shared: ApplicationContainer;
  readonly container: ContainerOptions;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly seams: InstanceSeams;
  readonly contexts: RuntimeContexts;
  readonly clock: Clock;
  readonly infrastructure: Infrastructure;
  /** The instance's build: the entries of an attested one carry its id. */
  readonly build?: StartedBuild | undefined;
  /** The OpenTelemetry sink of `createApp({ loggerProvider })`. */
  readonly otel?: OtelLogSink | undefined;
}

/** The instance's logger as the framework's own log writes to it: through the pipeline, a line whose mask may wait too. */
const frameworkViewOf = (logger: Logger, logs: LogPipeline): Logger =>
  withLateWrite(
    viewOfLogger(logger, (entry) => {
      logs.writeFramework(entry);
    }),
    (entry, masks) => {
      logs.writeFramework(entry, masks);
    },
  );

/**
 * An instance's PII (#120, #1301): its key (a test's instances share a fixed one when the application
 * sets none, #334; a token with no key fails the start), the mask of what it logs, and its log — and
 * the `Logger` its own components inject, masked as that log is, so none writes past the policies.
 * Every entry — the framework's, a component's `Logger`, a `StepLogger` — goes through the instance's
 * `LogPipeline` (#1610): stamped with the instance, the build and the step it is written in, and teed
 * to the `loggerProvider`.
 */
export function instancePiiOf(
  assembled: AssembledApplication,
  sources: InstancePiiSources,
): {
  readonly piiKey: ApplicationPiiKey;
  readonly mask: ApplicationPiiMask;
  readonly log: FrameworkLog;
  /** The instance's log pipeline (#1610): its entries written and its provider flushed with the instance. */
  readonly logs: LogPipeline;
  /** What the instance's stores run on: its logger writes through the pipeline, its checkpoints sealed with a `piiSecret` (#1401). */
  readonly infrastructure: Infrastructure;
} {
  const { shared, infrastructure, seams } = sources;
  const piiKey = applicationPiiKeyOf(assembled, {
    env: sources.processEnv,
    fallback: seams.piiTestKey,
    isInstanceKeyAllowed: seams.piiInstanceKeys === true,
  });
  const { processEnv, contexts, clock } = sources;
  const keyed = keyedInfrastructureOf(infrastructure, assembled, { env: processEnv, piiKey });
  // what `Idempotency` injects is the sealed store too (#1763): set before anything that may reach it is created
  shared.instances.set(infrastructure.outboundCalls.constructor as Class, keyed.outboundCalls);
  const { key: fieldKey, previousKey: previousFieldKey } = piiKey;
  const summaryKey = summaryKeyOf(piiKey.summaryRoot);
  const logs = new LogPipeline();
  const logger = frameworkViewOf(infrastructure.logger, logs);
  const onMaskFailed = maskFailedOn(frameworkLogOf(logger, clock));
  const piiParts = {
    ...{ processEnv, fieldKey, previousFieldKey, summaryKey, contexts, clock },
    onMaskFailed,
  };
  const mask = applicationPiiMaskOf(assembled, shared, sources.container, piiParts);
  const text = (message: string): string => mask.text(message);
  // what a component's `StepLogger` writes through; the container resolves it as it does the instance's `Logger`
  shared.instances.set(LogPipeline, logs);
  logs.bind({
    logger: infrastructure.logger,
    clock: sources.clock,
    application: sources.contexts.application,
    build: sources.build,
    mask,
    rulesOf: mask.rulesOf,
    contexts: sources.contexts,
    fieldKey: piiKey.key,
    otel: sources.otel,
  });
  const log = frameworkLogOf(logger, sources.clock, mask);
  shared.instances.set(
    infrastructure.logger.constructor as Class,
    maskedLoggerOf(infrastructure.logger, text, logs),
  );
  return { piiKey, mask, log, logs, infrastructure: { ...keyed, logger } };
}
