import { envOfProcess } from "../environments/define-env.js";
import { startComponents, stopComponents } from "../components/container/lifecycle.js";
import type { Class } from "../components/injection.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { resolvedStorageOf } from "../storage/storage-assembly.js";
import { applicationContainerOf, clockOf, resolveInfrastructure } from "./application-container.js";
import { applicationOf } from "./assemble.js";
import type { BuildApplicationOptions } from "./create-app.js";
import { assemblySnapshotHashOf } from "../describe/assembly-snapshot.js";
import { contextsOf } from "./instance-contexts.js";

/**
 * An application's execution history opened for reading (#401 PR 1, `agboss executions export`):
 * the application assembled, its stores created as an instance creates them
 * — and nothing else: no workflow built, no recovery sweep, no execution moved.
 */
export interface OpenedExecutionHistory {
  /** The application's name (`@Application({ name })`). */
  readonly application: string;
  /** Whether it keeps its history (`@Application({ retention: { executionRecords } })`). */
  readonly isKept: boolean;
  readonly history: ExecutionHistoryRepository;
  /** The digest of the assembly's resume snapshot: what its executions are stamped with (#1550). */
  readonly snapshotHash: string;
  /** The profiles it was opened under, as an execution's summary names them (`prod+economy`; `base` for none). */
  readonly profile: string;
  /** Stops and destroys what was created (the SQLite connection). */
  readonly close: () => Promise<void>;
}

/** Opens the execution history of `application` under its `profile`. */
export async function openExecutionHistory(
  application: Class,
  options: Pick<BuildApplicationOptions, "profile" | "processEnv"> & {
    /** The command that opens it, as an assembly error names it (default `agboss executions export`). */
    readonly command?: string;
  } = {},
): Promise<OpenedExecutionHistory> {
  const processEnv = options.processEnv ?? process.env;
  const assembled = await applicationOf(
    application,
    { profile: options.profile, processEnv, withoutIdempotencyKeys: true },
    options.command ?? "agboss executions export",
  );
  const created: unknown[] = [];
  const onCreate = (instance: unknown): void => {
    created.push(instance);
  };
  const clock = clockOf(assembled.modules, { onCreate });
  const contexts = contextsOf(assembled, options, {}, clock);
  const storage = resolvedStorageOf(assembled.storage, processEnv);
  const sources = { modules: assembled.modules, clock, contexts, storage };
  // the same process for the storage's references and for `deps: [appEnv]`
  const envOf = envOfProcess(processEnv);
  const shared = applicationContainerOf(sources, { onCreate, envOf });
  const { executionHistory } = resolveInfrastructure(shared, {
    application: shared,
    onCreate,
    envOf,
  });
  await startComponents(created);
  return {
    application: assembled.name,
    isKept: assembled.executionRecordRetention !== undefined,
    history: executionHistory,
    snapshotHash: assemblySnapshotHashOf(assembled),
    profile: assembled.profiles.length === 0 ? "base" : assembled.profiles.join("+"),
    close: () => stopComponents(created),
  };
}
