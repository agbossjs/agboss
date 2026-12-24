import { startComponents, stopComponents } from "../components/container/lifecycle.js";
import type { Class } from "../components/injection.js";
import type { Clock } from "../infrastructure/clock.js";
import type { AnyTenantApp } from "../app/types.js";
import type { ExecutionStreamRepository } from "../infrastructure/execution-stream.repository.js";
import { resolvedStorageOf } from "../storage/storage-assembly.js";
import { applicationContainerOf, resolveInfrastructure } from "./application-container.js";
import { openedApplicationEnv, openedOrStopped } from "./application-env.js";
import { applicationOf } from "./assemble.js";
import type { BuildApplicationOptions } from "./create-app.js";
import { contextsOf } from "./instance-contexts.js";
import { watchExecutionOf } from "./instance-watch.js";
import { recordsStreams } from "./stream-recording-setup.js";

/**
 * An application's execution streams opened for reading (#1613, `agboss executions watch`, the live inspector): the
 * application assembled, its stores created as an instance creates them — and nothing else: no workflow built, no
 * recovery sweep, no execution moved. `watchExecution` is `app.watchExecution` over those stores.
 */
export interface OpenedExecutionStream {
  /** The application's name (`@Application({ name })`). */
  readonly application: string;
  /** Whether it has a tenant context: a watch then names its tenant. */
  readonly hasTenantContext: boolean;
  /** Whether the application records its streams (`retention.executionStream`, or a store listed). */
  readonly isRecorded: boolean;
  /** The application's stream store, for what writes a stream by hand (a test, a tool) — `watchExecution` reads it. */
  readonly streams: ExecutionStreamRepository;
  readonly watchExecution: AnyTenantApp["watchExecution"];
  /** The application's clock: what a server of its streams waits on. */
  readonly clock: Clock;
  /** Stops and destroys what was created (the SQLite connection). */
  readonly close: () => Promise<void>;
}

/** Opens the execution streams of `application` under its `profile`. */
export async function openExecutionStream(
  application: Class,
  options: Pick<BuildApplicationOptions, "profile" | "processEnv" | "secretsFetch"> & {
    /** The command that opens it, as an assembly error names it (default `agboss executions watch`). */
    readonly command?: string;
  } = {},
): Promise<OpenedExecutionStream> {
  const processEnv = options.processEnv ?? process.env;
  const assembled = await applicationOf(
    application,
    { profile: options.profile, processEnv, withoutIdempotencyKeys: true },
    options.command ?? "agboss executions watch",
  );
  const env = await openedApplicationEnv(assembled, options);
  const { clock, created, envOf } = env;
  return openedOrStopped(created, async () => {
    const onCreate = (instance: unknown): void => {
      created.push(instance);
    };
    const contexts = contextsOf(assembled, options, {}, clock);
    const storage = resolvedStorageOf(assembled.storage, env.processEnv);
    const sources = { modules: assembled.modules, clock, contexts, storage };
    const shared = applicationContainerOf(sources, { onCreate, envOf });
    const infrastructure = resolveInfrastructure(shared, { application: shared, onCreate, envOf });
    await startComponents(created);
    return {
      application: assembled.name,
      hasTenantContext: assembled.hasTenantContext,
      isRecorded: recordsStreams(assembled),
      streams: infrastructure.executionStreams,
      clock: infrastructure.clock,
      watchExecution: watchExecutionOf({
        executionStreams: infrastructure.executionStreams,
        records: infrastructure.records,
        clock: infrastructure.clock,
      }),
      close: () => stopComponents(created),
    };
  });
}

/** Serves one execution's stream as server-sent events from an opened store (the CLI's inspector). */
export { writeExecutionSse as serveExecutionSse } from "../http/execution-sse-serve.js";
