import { appFileSlotsOf } from "../a2a/files/a2a-file-pool.js";
import { callerKeyOf, tenantKeyOf } from "../a2a/files/a2a-file-slots.js";
import type { FileTransport } from "../a2a/files/a2a-file-transport.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { lazyLoad, systemClock } from "../infrastructure/clock.js";
import type { BudgetMeter } from "../budgets/execution-budgets.js";
import { recordReportedCost } from "../finops/usage.js";
import type { AgentDefinition } from "../graph/agent-loop/deps.js";
import type { GraphDeps } from "../graph/deps.js";
import { kilobytes } from "../units/index.js";
import { VERIFY_PROMPT_VERSION } from "./redactor-prompts.js";
import { valuesForRedactor } from "./redaction-values.js";
import type { FileContent, FileReadContext } from "./file-bytes.js";
import type { ResolvedModelFiles } from "./file-settings.js";
import type { UsageRecord } from "../finops/usage.js";
import type { Usd } from "../units/index.js";
import {
  FileRedactor,
  ModelImageRedactor,
  type RedactedCopy,
  type RedactionPlan,
  type RedactionSite,
} from "./file-redactor.js";
import {
  FileTranscriber,
  ModelFileTranscriber,
  type TranscriptionResult,
} from "./file-transcriber.js";
import type { FileRuntime } from "./visit-files.js";

/** The most turns of a thread looked at for the executions that own its files. */
const THREAD_TURNS = 1000;

/** The https transport, loaded at the first download: its tracing is not part of the root import. */
const lazyHttpsTransport: FileTransport = async (url, signal) => {
  const { httpsFileTransport } = await lazyLoad(import("../a2a/files/a2a-file-transport.js"));
  return httpsFileTransport(url, signal);
};

/**
 * What an agent's loop reads its files with (#899), made once per agent from the workflow's deps: the
 * file store and the transcriber the application's container made, the agent's transcription model, the
 * frame of the execution that runs it (its tenant, its task, its signal).
 */

/** The execution a read runs in; a file belongs to its execution's task, so outside one there is none. */
function executionOf() {
  const execution = currentFrame()?.execution;
  if (execution === undefined) throw new TypeError("a model's files are read inside an execution");
  return execution;
}

/** The read context of the execution the agent runs in: its store, its task, its signal and limits. */
function readContextOf(deps: GraphDeps<string>, settings: ResolvedModelFiles): FileReadContext {
  const execution = executionOf();
  const store = deps.container.get(FileRepository);
  return {
    store,
    tenantId: execution.tenant.tenantId,
    ownerId: rootFactsOf(execution).executionId,
    signal: execution.signal,
    clock: deps.clock ?? systemClock,
    transport: lazyHttpsTransport,
    // the agent's workflow `@FilePolicy` (#1316)
    allowedOrigins: settings.allowedOrigins,
    fetchTimeout: settings.fetchTimeout,
    // the settings hold a plain number of bytes: dividing by 1,024 is exact, `kilobytes` multiplies back
    maxFileSize: kilobytes(settings.maxFileSize / 1024),
    // the fetch's slots are the application's, shared with its A2A listeners, with the listener's keys (#1297)
    slots: appFileSlotsOf(store, settings.fetchPool),
    caller: {
      tenant: tenantKeyOf(execution.tenant.tenantId),
      owner: callerKeyOf(execution.tenant.tenantId, execution.ownerId),
    },
  };
}

/** The root executions of the thread the agent runs in: whose files a history file may be. */
async function threadOwnersOf(deps: GraphDeps<string>): Promise<readonly string[]> {
  const { tenant, threadId } = executionOf();
  const turns = await deps.container
    .get(ExecutionRecordRepository)
    .lastTurns(tenant.tenantId, threadId, THREAD_TURNS);
  return turns.flatMap((turn) => (turn.runId === null ? [] : [turn.runId]));
}

/** What a project's own service reported it cost, as the spend of the call (a model call reports its own). */
const withReportedCost = <T extends { readonly cost?: Usd; readonly usage?: UsageRecord }>(
  result: T,
  caller: string,
  name: string,
): T =>
  result.cost === undefined || result.usage !== undefined
    ? result
    : { ...result, usage: recordReportedCost({ name, costCaller: caller }, result.cost) };

/** One transcription: the built-in on the agent's model, or the project's own transcriber. */
async function transcribeFile(
  deps: GraphDeps<string>,
  agent: string,
  file: FileContent,
): Promise<TranscriptionResult> {
  const { tenant, signal } = executionOf();
  const options = { signal, tenantId: tenant.tenantId };
  const instance = deps.container.get(FileTranscriber);
  if (instance instanceof ModelFileTranscriber) {
    const binding = deps.registry.fileTranscribers.get(agent);
    if (binding === undefined) throw new TypeError(`${agent}: no transcription model is bound`);
    return instance.transcribeWith(binding, file, options, deps.log);
  }
  return withReportedCost(
    await instance.transcribe(file, options),
    "files:transcriber",
    "transcriber",
  );
}

/** One redaction, its spend counted by `site`: the built-in on the agent's model, or the project's own redactor. */
async function redactFile(
  deps: GraphDeps<string>,
  agent: string,
  settings: ResolvedModelFiles,
  file: FileContent,
  plan: RedactionPlan,
  site: RedactionSite,
): Promise<RedactedCopy> {
  const { tenant, signal } = executionOf();
  // the exact values go to the redaction model only where the providers or the setting allow it (#899 §6)
  const values = valuesForRedactor(settings, plan.values);
  const options = { ...plan, values, signal, tenantId: tenant.tenantId };
  const instance = deps.container.get(FileRedactor);
  if (instance instanceof ModelImageRedactor) {
    const binding = deps.registry.fileRedactors.get(agent);
    if (binding === undefined) throw new TypeError(`${agent}: no redaction model is bound`);
    const verifying = { ...site, isVerified: settings.verifyRedaction };
    return instance.redactWith(binding, agent, file, options, deps.log, verifying);
  }
  const {
    file: copy,
    found,
    usage,
  } = withReportedCost(await instance.redact(file, options), "files:redactor", "redactor");
  if (usage !== undefined) site.tallySpend([usage]);
  return { file: copy, found };
}

/** The agent's file runtime; none when it did not opt in to files. */
export function fileRuntimeOf(
  deps: GraphDeps<string>,
  agent: AgentDefinition,
): FileRuntime | undefined {
  const { files: settings } = agent;
  if (settings === undefined) return undefined;
  return {
    agent: agent.name,
    settings,
    maxResultSize: agent.maxResultSize,
    transcriberKey: () =>
      `${deps.container.get(FileTranscriber).constructor.name}:${settings.transcriptionModel}`,
    redactorKey: () => {
      const redactor = deps.container.get(FileRedactor);
      const key = `${redactor.constructor.name}:${settings.redactionModel}`;
      // only the built-in verifies: neither an unverified copy nor one another prompt passed is reused as verified
      if (!(redactor instanceof ModelImageRedactor)) return key;
      return settings.verifyRedaction
        ? `${key}:verify=true:prompt=${VERIFY_PROMPT_VERSION}`
        : `${key}:verify=false`;
    },
    supportsRedaction: (mediaType) => deps.container.get(FileRedactor).supports(mediaType),
    threadOwners: () => threadOwnersOf(deps),
    log: deps.log,
    context: () => readContextOf(deps, settings),
    transcribe: (file) => transcribeFile(deps, agent.name, file),
    redact: (file, plan, site) => redactFile(deps, agent.name, settings, file, plan, site),
  };
}

/** What the files of an agent's answer are read with (#899 §8): its file runtime and the pass's budgets. */
export interface AnswerFileReading {
  readonly runtime: FileRuntime | undefined;
  readonly budgets: BudgetMeter;
}
