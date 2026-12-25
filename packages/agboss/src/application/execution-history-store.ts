import { startComponents, stopComponents } from "../components/container/lifecycle.js";
import type { Class } from "../components/injection.js";
import type { OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import { variableOfSecretRef } from "../environments/secret.js";
import type {
  ExecutionHistoryRecord,
  ExecutionHistoryRepository,
} from "../infrastructure/execution-history.repository.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { environmentNameOf, sealOfRecord } from "../infrastructure/record-seal.js";
import { resolvedStorageOf } from "../storage/storage-assembly.js";
import { applicationContainerOf, resolveInfrastructure } from "./application-container.js";
import { openedApplicationEnv, openedOrStopped } from "./application-env.js";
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
  /**
   * The seal of a record this application exports (#1621), under its `piiSecret`, for its profile and the owner of the record's
   * thread: a live fork takes the exported record by it. `undefined`: the application names no secret, or its variable has no
   * value here — the export is then unsealed.
   */
  readonly sealOf: ((record: ExecutionHistoryRecord) => Promise<string | undefined>) | undefined;
  /** Stops and destroys what was created (the SQLite connection). */
  readonly close: () => Promise<void>;
}

/** What seals the records of an export; a secret with no value in `env` seals nothing, and is no reason to refuse the export. */
function recordSealOf(
  secret: SecretRef | OptionalSecretRef | undefined,
  env: NodeJS.ProcessEnv,
  {
    environment,
    turns,
  }: {
    readonly environment: string;
    readonly turns: Pick<ExecutionRecordRepository, "threadOwner">;
  },
): OpenedExecutionHistory["sealOf"] {
  const key = secret === undefined ? undefined : env[variableOfSecretRef(secret)];
  if (key === undefined || key === "") return undefined;
  return async (record) => {
    const { workflow, tenantId, threadId } = record;
    const thread = await turns.threadOwner(workflow.name, tenantId, threadId);
    return sealOfRecord(record, key, { environment, ownerId: thread?.owner });
  };
}

/** Opens the execution history of `application` under its `profile`. */
export async function openExecutionHistory(
  application: Class,
  options: Pick<BuildApplicationOptions, "profile" | "processEnv" | "secretsFetch"> & {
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
    const { executionHistory, records } = resolveInfrastructure(shared, {
      application: shared,
      onCreate,
      envOf,
    });
    await startComponents(created);
    const profile = environmentNameOf(assembled.profiles);
    return {
      application: assembled.name,
      isKept: assembled.executionRecordRetention !== undefined,
      history: executionHistory,
      snapshotHash: assemblySnapshotHashOf(assembled),
      profile,
      sealOf: recordSealOf(assembled.storage?.database?.meta.piiSecret, env.processEnv, {
        environment: profile,
        turns: records,
      }),
      close: () => stopComponents(created),
    };
  });
}
