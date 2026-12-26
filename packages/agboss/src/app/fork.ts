import type { ProfileSelection } from "../config/profile-names.js";
import { ForkError } from "../core/error-families/fork-errors.js";
import { tenantRead } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { Class } from "../components/injection.js";
import { ForkRun, FORK_RUN_KEY } from "../run/fork-run.js";
import type { BuiltApp } from "./create-app.js";
import { recordFork } from "./fork-audit.js";
import { checkContexts, contextsOf } from "./fork-contexts.js";
import { effectsOfFork } from "./fork-effects.js";
import { assertLiveForkable, assertStillForkable, type LiveForkParts } from "./fork-live.js";
import { overlaidWorkflowOf } from "./fork-overlays.js";
import { profileTargetOf } from "./fork-profile.js";
import { provenanceOf } from "./fork-provenance.js";
import { rehydrate } from "./fork-rehydrate.js";
import { forkReplayOf, type ForkReplay } from "./fork-replay.js";
import { checkMockTargets, checkRequest, dryRunOf } from "./fork-request.js";
import { forkSourceOf, type ForkRecordSources, type ResolvedForkSource } from "./fork-source.js";
import { maskedStateOf, surrogatedRecord, type ForkMaskedState } from "./fork-surrogates.js";
import { forkMemoryOf } from "./fork-thread.js";
import type {
  ForkEffect,
  ForkExecutionOutput,
  ForkExecutionRequest,
  ForkRehydrated,
} from "./fork-types.js";
import { operatorCallerOf } from "./operator-caller.js";
import type { ForkOrigin } from "../infrastructure/execution-erasure.js";
import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import type { ExecutionAuditLogRepository } from "../infrastructure/execution-audit-log.repository.js";
import type { OutboundCallsReader } from "./app-deps-parts.js";
import type { ExecutionOptions, ExecutionOutput } from "./types.js";

/**
 * `app.fork` (#1621): a new execution that starts right before a step of a kept or resting one, on the state its earlier
 * steps left — none of them runs again, so none is paid for or written twice. A dry run unless it is told otherwise, on
 * surrogates for what the record holds masked; a live one runs only on what the record proves (`fork-live.ts`). It never
 * moves the source: the fork has an execution id and a thread of its own.
 */

/** What `app.fork` needs of its instance. */
export interface ForkSources extends ForkRecordSources {
  readonly outboundCalls: OutboundCallsReader;
  readonly auditLog: ExecutionAuditLogRepository;
  /** The key the audit row's pseudonym of the actor is made with; without one the row names nobody. */
  readonly actorKeyring?: ActorKeyring | undefined;
  /** The id of a live fork's own thread. */
  readonly newThreadId: () => string;
  /** Builds a temporary workflow set under `overrides.profile` for a dry-run fork (#1621). */
  readonly withProfile?:
    | ((profile: ProfileSelection) => Promise<{
        readonly workflows: readonly BuiltApp[];
        readonly close: () => Promise<void>;
      }>)
    | undefined;
  /** The instance's own `execute`: it routes the start to its workflow and answers a dry run. */
  readonly execute: (
    start: Class,
    input: unknown,
    options: ExecutionOptions,
    /** The workflow to run it on when the fork overrides prompts or models of it. */
    on?: BuiltApp,
  ) => Promise<ExecutionOutput>;
}

/** What is known of a fork once its source is read. */
export interface RebuiltFork {
  readonly source: ResolvedForkSource;
  /** The state the fork runs on: surrogates stand for what a mask hid. */
  readonly state: ForkRehydrated;
  /** The record that state was rebuilt from: its calls hold the same surrogates. */
  readonly forkable: ResolvedForkSource["record"];
  readonly fileTranscripts: Readonly<Record<string, string>>;
  readonly masked: ForkMaskedState;
  readonly effects: readonly ForkEffect[];
  readonly memory: Awaited<ReturnType<typeof forkMemoryOf>>;
  /** What a live fork was checked on; none for a dry run. */
  readonly live: LiveForkParts | undefined;
}

export async function forkIn(
  sources: ForkSources,
  request: ForkExecutionRequest & { readonly tenantId?: string },
): Promise<ForkExecutionOutput> {
  const tenantId = request.tenantId ?? DEFAULT_TENANT_ID;
  checkRequest(request);
  checkContexts(request, tenantId);
  const caller = operatorCallerOf("app.fork options", tenantId, request);
  return tenantRead(tenantId, async () => {
    const source = await forkSourceOf(sources, request, { tenantId, caller });
    const { workflow, record } = source;
    const { targetWorkflow, targetWorkflows, close } = await profileTargetOf(
      sources,
      workflow,
      record.executionId,
      request.overrides?.profile,
    );
    try {
      checkMockTargets(dryRunOf(request).mocks, targetWorkflow, targetWorkflows);
      const on = await overlaidWorkflowOf(targetWorkflow, targetWorkflows, request.overrides);
      const rebuilt = await rebuiltOf(sources, request, source, tenantId);
      const start = workflow.deps.graph.nodes.get(record.start.name)?.component;
      if (start === undefined)
        throw new ForkError.UnknownStep({ nodeId: record.start.name, targets: [] });
      const replay = forkReplayOf(request.boundaryMode ?? "live", rebuilt.forkable, rebuilt.state);
      const options = optionsOf(sources, request, { ...rebuilt, replay }, tenantId);
      const fork = provenanceOf(request, rebuilt);
      await request.onReady?.(fork);
      const run = (): Promise<ExecutionOutput> =>
        sources.execute(start, rebuilt.state.startInput, options, on === workflow ? undefined : on);
      if (replay === undefined) return { ...(await run()), fork };
      const result = await replay.run(run);
      return { ...result, fork: { ...fork, replay: replay.counts } };
    } finally {
      await close();
    }
  });
}

/** A source with stand-ins for what a mask hid; the application's own checkpoint read raw has nothing to stand in for. */
const forkableOf = ({ record, isRaw, workflow }: ResolvedForkSource) =>
  isRaw
    ? { record, fileTranscripts: record.fileTranscripts ?? {} }
    : surrogatedRecord(record, workflow.deps.graph);

/** The state the fork starts from; a live one is refused here for whatever the record does not prove. */
async function rebuiltOf(
  { history, outboundCalls }: ForkSources,
  request: ForkExecutionRequest,
  source: ResolvedForkSource,
  tenantId: string,
): Promise<RebuiltFork> {
  const { record, workflow, isRaw } = source;
  const { deps } = workflow;
  // as the record holds it, for the fields a mask hid; and as the fork runs on it
  const kept = rehydrate(record, deps.graph, request.fromStep);
  const { record: forkable, fileTranscripts } = forkableOf(source);
  const state = rehydrate(forkable, deps.graph, request.fromStep);
  const masked = maskedStateOf(kept, state);
  const effects = effectsOfFork(deps, state.target.nodeId);
  const live: LiveForkParts | undefined =
    request.dryRun === false
      ? {
          ...{ request, history, outboundCalls, deps, record, isRaw, masked, effects, state: kept },
          index: kept.target.index,
          contexts: contextsOf(request, source, tenantId),
        }
      : undefined;
  const checked = async () => {
    if (live !== undefined) await assertLiveForkable(live);
    return forkMemoryOf(
      source,
      history,
      live !== undefined,
      request.allowSurrogateLiveEffects === true,
    );
  };
  const memory = await checked().catch(async (error: unknown) => {
    // an erasure since takes away what the checks read: it is what the caller is told, not what they missed
    await source.confirm();
    throw error;
  });
  return { source, state, forkable, fileTranscripts, masked, effects, memory, live };
}

/** What a live fork is claimed with: an erasure of any of the three finds the fork. */
const originOf = ({ record, ownerId }: ResolvedForkSource): ForkOrigin => ({
  rootExecutionId: record.executionId,
  threadId: record.threadId,
  ownerId,
});

/** The options of the fork's `execute`: a new execution of the source's owner, on its rebuilt state. */
function optionsOf(
  sources: ForkSources,
  request: ForkExecutionRequest,
  {
    source,
    state,
    ...parts
  }: Pick<RebuiltFork, "source" | "state" | "fileTranscripts" | "memory" | "live"> & {
    readonly replay: ForkReplay | undefined;
  },
  tenantId: string,
): ExecutionOptions {
  const { signal, onStream, includeRecord, maxSpendUsd, maxTokens } = request;
  const { record, ownerId, confirm } = source;
  const { memory, fileTranscripts, replay, live } = parts;
  const isLive = live !== undefined;
  const run = new ForkRun(record.executionId, state, {
    ...{ memory, fileTranscripts, replay, actor: request.actor?.id },
    cap: { maxSpendUsd, maxTokens },
    ...(isLive ? { forkedFrom: originOf(source) } : {}),
    confirm: async (executionId) => {
      await confirm();
      if (live !== undefined) await assertStillForkable(live);
      await recordFork(sources, source, { request, executionId, target: state.target });
    },
  });
  return {
    dryRun: isLive ? false : dryRunOf(request),
    // named before its id is claimed: an erasure finds the thread of a live fork from its first row on
    ...(isLive ? { threadId: sources.newThreadId() } : {}),
    ...contextsOf(request, source, tenantId),
    configurable: { [FORK_RUN_KEY]: run },
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(signal === undefined ? {} : { signal }),
    ...(onStream === undefined ? {} : { onStream }),
    ...(includeRecord === undefined ? {} : { includeRecord }),
  };
}
