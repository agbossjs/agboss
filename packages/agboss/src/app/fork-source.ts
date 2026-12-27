import { isDeepStrictEqual } from "node:util";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { ForkError } from "../core/error-families/fork-errors.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../infrastructure/execution-history-types.js";
import type { ExportedExecutionRecord } from "../infrastructure/record-seal.js";
import { checkThreadAccess } from "../run/thread.js";
import type { Turn } from "../turns/index.js";
import type { BuiltApp } from "./create-app.js";
import { liveRecordOf } from "./fork-checkpoint.js";
import { OPEN_TURNS } from "./fork-line.js";
import { isOfTenant, missingPartOf } from "./fork-record-shape.js";
import { assertKept, assertUpToDate, vouchedOf, type ErasureMarks } from "./fork-trust.js";
import type { ForkExecutionRequest, ForkSourceKind } from "./fork-types.js";
import type { OperatorCaller } from "./operator-caller.js";

/**
 * Where a fork's state comes from (#1621): the application's history, the checkpoint of an execution that rests paused or held,
 * else a record the caller hands in, each for the tenant and the owner the call is made for. What is not theirs is refused as what nobody kept is.
 */

/** What a source is looked for in. */
export interface ForkRecordSources {
  readonly history: ExecutionHistoryRepository;
  readonly workflows: readonly BuiltApp[];
  readonly marks: ErasureMarks;
}

/** A source as the fork runs on it. */
export interface ResolvedForkSource {
  readonly record: ExecutionHistoryRecord;
  readonly workflow: BuiltApp;
  readonly kind: ForkSourceKind;
  /** Whether it holds the values of the application's own checkpoint as they are (`surrogatePii: false`): none is masked. */
  readonly isRaw: boolean;
  /** The other turns of its thread the caller handed in; `undefined` for a source of this application's stores. */
  readonly beside: readonly ExecutionHistoryRecord[] | undefined;
  /** Whether this application says the record is as it wrote it: its own history's, or under its seal. */
  readonly isVouched: boolean;
  /** The owner of the source's thread, whose the fork is too; none for a dry run on a record whose thread is not known here. */
  readonly ownerId: string | undefined;
  /** Refuses it once it, or a turn of its thread the caller handed in, was erased: asked again before the fork is written. */
  readonly confirm: () => Promise<void>;
}

const isLive = ({ dryRun }: ForkExecutionRequest): boolean => dryRun === false;

interface Found extends Pick<ResolvedForkSource, "record" | "kind" | "isRaw"> {
  readonly beside: readonly ExportedExecutionRecord[] | undefined;
}

/** Who a fork is made for: the tenant the call was allowed for, and its caller there. */
export interface ForkCaller {
  readonly tenantId: string;
  readonly caller: OperatorCaller;
}

function assertWhole(record: ExecutionHistoryRecord): void {
  const problem = missingPartOf(record);
  if (problem !== undefined)
    throw new ForkError.InvalidRecord({ executionId: record.executionId, problem });
}

/**
 * The source among the records handed in, and the others of its thread: an export may hold many threads, and what is of
 * another one, tenant or application never reaches the fork. What a record says of its tenant is never taken for a
 * permission; `undefined` when none is the caller's tenant's. Two that differ are refused: their order says nothing of
 * which is true.
 */
function handedIn(
  // Stryker disable next-line ArrayDeclaration: equivalent — a stand-in string has executionId undefined, which never matches executionId
  { executionId, records = [] }: ForkExecutionRequest,
  tenantId: string,
): Found | undefined {
  const own = records.filter((one) => one.executionId === executionId && isOfTenant(one, tenantId));
  const [source] = own;
  if (source === undefined) return undefined;
  if (own.some((one) => !isDeepStrictEqual(one, source)))
    throw new ForkError.InvalidRecord({ executionId, problem: "ambiguous" });
  assertWhole(source);
  const sameThread = records.filter(
    (one) =>
      one.executionId !== executionId &&
      one.threadId === source.threadId &&
      isOfTenant(one, tenantId),
  );
  for (const one of sameThread) assertWhole(one);
  const beside = sameThread.filter((one) => one.application.name === source.application.name);
  return { record: source, beside, kind: "exported-record", isRaw: false };
}

const workflowNamed = (workflows: readonly BuiltApp[], name: string): BuiltApp | undefined =>
  workflows.find((one) => one.deps.config.name === name);

const isOfAnother = (error: unknown): boolean =>
  error instanceof ExecutionError.ThreadOwnerMismatch ||
  error instanceof ExecutionError.UnknownThread;

/**
 * The caller's right to a thread, as `execute` and `cancel` check it. A refusal says what an id nobody kept says, so it does not
 * tell that the execution exists.
 */
async function checkCaller(
  { deps }: BuiltApp,
  { executionId, threadId }: { readonly executionId: string; readonly threadId: string },
  { tenantId, caller }: ForkCaller,
): Promise<void> {
  const { ownerId, anyOwner } = caller;
  const access = { tenantId, threadId, ownerId, ...(anyOwner ? { anyOwner } : {}) };
  await checkThreadAccess(deps.turns, deps.config.name, access).catch((error: unknown) => {
    throw isOfAnother(error) ? new ForkError.SourceNotFound({ executionId }) : error;
  });
}

/** The turn an execution writes, in whichever workflow's store has it. */
async function turnOf(workflows: readonly BuiltApp[], tenantId: string, executionId: string) {
  for (const { deps } of workflows) {
    const turn = await deps.turns.findByTenantIdAndRunId(tenantId, executionId);
    if (turn !== undefined) return turn;
  }
  return undefined;
}

/**
 * The record of an execution that rests paused or held, from its checkpoint; `undefined` for one that ended or is not here, and
 * refused for one that runs. What
 * its nodes were, and what it was forked from, only `kept` says, saved when it came to rest.
 */
async function restingSource(
  workflows: readonly BuiltApp[],
  { executionId, surrogatePii }: ForkExecutionRequest,
  by: ForkCaller,
  kept: ExecutionHistoryRecord | undefined,
): Promise<Found | undefined> {
  const { tenantId } = by;
  const turn = await turnOf(workflows, tenantId, executionId);
  const workflow = turn && workflowNamed(workflows, turn.workflow);
  if (turn === undefined || workflow === undefined || !OPEN_TURNS.has(turn.status))
    return undefined;
  // the turn's row says only whose thread it is: the checkpoint and its files are read for its owner alone
  await checkCaller(workflow, { executionId, threadId: turn.threadId }, by);
  // it went on since its record was kept, which may still say that it rests
  if (turn.status !== "paused") throw new ForkError.RunningHeader({ executionId });
  const isRaw = surrogatePii === false;
  const startedVersion = turn.configVersion ?? workflow.deps.config.version;
  const state = { runId: executionId, threadId: turn.threadId, tenantId, startedVersion };
  const live = await liveRecordOf(workflow.deps, state, isRaw);
  const record = { ...live, ...savedAtRest(turn, kept) };
  return { record, kind: "live-checkpoint", isRaw, beside: undefined };
}

/** What only the kept record says of an execution at rest: its nodes, and what it was forked from. */
function savedAtRest(
  turn: Turn,
  kept: ExecutionHistoryRecord | undefined,
): Pick<ExecutionHistoryRecord, "graph" | "replayOf"> {
  const { graph, replayOf = turn.replayOf ?? undefined } = kept ?? {};
  return {
    ...(graph === undefined ? {} : { graph }),
    ...(replayOf === undefined ? {} : { replayOf }),
  };
}

const isMoving = ({ status }: ExecutionHistoryRecord): boolean =>
  status === ExecutionHistoryStatus.Paused || status === ExecutionHistoryStatus.Running;

/** This application's own record, whatever the caller hands in: a file may be older than what the source has done since. */
async function foundSource(
  { history, workflows }: ForkRecordSources,
  request: ForkExecutionRequest,
  by: ForkCaller,
): Promise<Found | undefined> {
  const { tenantId } = by;
  const found = await history.findByTenantIdAndExecutionId(tenantId, request.executionId);
  const kept = found !== undefined && isOfTenant(found, tenantId) ? found : undefined;
  if (kept === undefined || isMoving(kept)) {
    const resting = await restingSource(workflows, request, by, kept);
    if (resting !== undefined) return resting;
  }
  if (kept === undefined) return handedIn(request, tenantId);
  assertWhole(kept);
  return { record: kept, kind: "execution-history", isRaw: false, beside: undefined };
}

/** The owner of the source's thread, once the caller is known to reach it. */
async function checkedOwnerOf(
  workflow: BuiltApp,
  { record, beside }: Found,
  by: ForkCaller,
  isLive: boolean,
): Promise<{ readonly owner: string | undefined; readonly isKnown: boolean }> {
  const { turns, config } = workflow.deps;
  const thread = await turns.threadOwner(config.name, by.tenantId, record.threadId);
  // a handed-in record may be of a thread this store never had: it says nothing of its owner, and there is none to compare. An
  // execution whose thread is gone says no longer whose it was: an operator alone reaches it, and only dry
  const isUnowned = beside !== undefined || (by.caller.anyOwner && !isLive);
  // Stryker disable next-line ObjectLiteral: equivalent — checkedOwnerOf is private and forkSourceOf treats missing owner as undefined and missing isKnown as false
  if (thread === undefined && isUnowned) return { owner: undefined, isKnown: false };
  await checkCaller(workflow, record, by);
  return { owner: thread?.owner, isKnown: thread !== undefined };
}

/** What a handed-in source and the turns beside it are worth: the copy the seal vouches for, else the record as it was given. */
function trustedOf(
  { workflows }: ForkRecordSources,
  // Stryker disable next-line ArrayDeclaration: equivalent — sole caller in forkSourceOf guards beside === undefined, so this default is unreachable
  { record, beside = [] }: Pick<Found, "record" | "beside">,
  request: ForkExecutionRequest,
  ownerId: string | undefined,
): Pick<ResolvedForkSource, "record" | "isVouched"> {
  const vouched = [record, ...beside].map((one) => vouchedOf(workflows, one, ownerId));
  const refused = [record, ...beside].find((_, at) => vouched[at] === undefined);
  if (refused === undefined) return { record: vouched[0] ?? record, isVouched: true };
  if (isLive(request)) throw new ForkError.UntrustedSource({ executionId: refused.executionId });
  return { record, isVouched: false };
}

/** The execution a request names, or `fork.source-not-found`. */
export async function forkSourceOf(
  sources: ForkRecordSources,
  request: ForkExecutionRequest,
  by: ForkCaller,
): Promise<ResolvedForkSource> {
  const { executionId } = request;
  const found = await foundSource(sources, request, by);
  const workflow = found && workflowNamed(sources.workflows, found.record.workflow.name);
  if (found === undefined || workflow === undefined)
    throw new ForkError.SourceNotFound({ executionId });
  const { beside, kind, isRaw } = found;
  const { owner, isKnown } = await checkedOwnerOf(workflow, found, by, request.dryRun === false);
  const trusted =
    beside === undefined
      ? { record: found.record, isVouched: true }
      : trustedOf(sources, found, request, isKnown ? owner : by.caller.ownerId);
  const confirm = (): Promise<void> =>
    beside !== undefined
      ? assertUpToDate(sources.marks, [found.record, ...beside], isLive(request))
      : assertKept(sources.marks, found.record);
  await confirm();
  // a live fork is kept: one of a thread that is gone would escape the erasure of its owner
  if (isLive(request) && !isKnown) throw new ForkError.SourceNotFound({ executionId });
  return { ...trusted, kind, isRaw, beside, workflow, ownerId: owner, confirm };
}
