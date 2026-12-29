import { errorRecordOf } from "../../core/error-record.js";
import type { CompensationEntry } from "../../flow/compensation.js";
import type { UsageRecord } from "../../finops/usage.js";
import { compensationKeyOf } from "../../flow/context/idempotency.js";
import type { PriceHolds } from "../../flow/runtime/budget-services.js";
import { completedForUndo } from "../../flow/runtime/compensation/completed-step.js";
import {
  keepUnknownEffects,
  unknownEffectsOf,
  type KeptEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import { callKeyDigestUnder } from "../../infrastructure/business-key-digest.js";
import { isSameVisit } from "../../infrastructure/effect-undo.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { OutboundCallRecord } from "../../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import type { AppDeps } from "../app-deps.js";
import { isHandedOver } from "../handed-over-error.js";
import { treeOf } from "../tree-ends.js";
import { cutOffStepsOf } from "./cut-off-steps.js";
import { keptEntries } from "./kept-entries.js";
import { recordedCallsListed } from "./recorded-calls.js";
import { undoSiteOf, type TreeUndoSites } from "./tree-undo-sites.js";

/**
 * The undos a cancelled tree owes for calls that were carried out after their step was cut off (#1843): the outcome came from
 * an operator, a late answer or a lookup, and the step had not returned, so no entry says what to undo. Each such step is
 * completed for its undo (`completed-step.ts`), its entry kept in the checkpoint, and the tree's undo goes on with it: a crash
 * before the entry is kept runs the step again under the same keys, one after it finds the entry. A step that cannot be
 * completed is a person's: its effect says so, and the tree is held. One try each time the tree comes to its end: under the
 * hold that stands it is not tried again, a lift tries once more.
 */

/** A step whose undo is owed: the calls it made that were carried out. */
interface OwedStep {
  readonly key: string;
  readonly calls: readonly KeptEffect[];
}

/** Where the owed steps run again, and the budgets the prices of the calls they read again count in, refusing none (#1609). */
type OwedSites = TreeUndoSites & { readonly prices?: PriceHolds | undefined };

/** What opening the owed undos gave. */
export interface OpenedUndos {
  readonly entries: readonly CompensationEntry[];
  /** The calls whose undo could not be learned: they hold the tree. */
  readonly byHand: readonly KeptEffect[];
  /** What the steps spent meanwhile, also those that failed. */
  readonly usage: readonly UsageRecord[];
}

/** The keys of the tree's calls that were carried out. */
async function carriedOutIn(
  { compensation }: Pick<AppDeps, "compensation">,
  { tenantId, rootExecutionId }: ExecutionTree,
): Promise<ReadonlySet<string>> {
  const calls = await compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId(
    tenantId,
    rootExecutionId,
  );
  // Stryker disable next-line ArrayDeclaration: equivalent: a string sentinel has no status matching OutboundCallStatus.Completed
  const ended = (calls ?? []).filter(({ status }) => status === OutboundCallStatus.Completed);
  return new Set(ended.map(({ idempotencyKey }) => idempotencyKey));
}

/** The steps owed: a call of theirs was carried out, none is still waited for, and no entry says yet what to undo. */
async function owedSteps(
  sites: TreeUndoSites,
  known: readonly CompensationEntry[],
  unknown: readonly KeptEffect[],
  recordedByHand: KeptEffect[],
): Promise<readonly OwedStep[]> {
  const { deps, state } = sites;
  const trees = deps.compensation?.trees;
  if (trees === undefined) return [];
  const tree = treeOf(state);
  recordedByHand.push(...(await recordedCallsListed(sites)));
  const { effects } = await unknownEffectsOf({ trees, tree });
  // an undo's own call is asked for again by the undo itself
  const told = new Set([
    ...known.flatMap(({ key }) => [key, compensationKeyOf(key)]),
    ...unknown.map(({ undoOf }) => undoOf),
  ]);
  const left = effects.filter(
    ({ undoOf, needsUndoByHand }) =>
      undoOf !== undefined && needsUndoByHand !== true && !told.has(undoOf),
  );
  if (left.length === 0) return [];
  const carriedOut = await carriedOutIn(deps, tree);
  const steps = new Map<string, KeptEffect[]>();
  for (const effect of left) {
    const {
      // Stryker disable next-line StringLiteral: key is only compared against real non-empty idempotency keys
      undoOf: key = "",
      callId = "",
    } = effect;
    if (carriedOut.has(callId)) steps.set(key, [...(steps.get(key) ?? []), effect]);
  }
  return [...steps].map(([key, calls]) => ({ key, calls }));
}

/** Whether a call row may belong to `stepKey` among `steps` sharing the same node and visit. */
function isCallOfStep(
  call: OutboundCallRecord,
  stepKey: string,
  nearKeys: readonly string[],
  secrets: readonly string[],
): boolean {
  if (nearKeys.length < 2 || secrets.length === 0) return true;
  const { tenantId, name, idempotencyKey } = call;
  const matches = (key: string): boolean =>
    secrets.some(
      (secret) =>
        callKeyDigestUnder(secret, { tenantId, name, idempotencyKey: key }) === idempotencyKey,
    );
  if (matches(stepKey)) return true;
  return !nearKeys.some((other) => other !== stepKey && matches(other));
}

/** Refuses to undo automatically if the store holds a non-failed effect of the step that the re-run did not read. */
async function assertNoUnreadEffects(
  sites: TreeUndoSites,
  executionId: string,
  stepKey: string,
  step: { readonly nodeId: string; readonly visitNumber: number },
  readCalls: ReadonlySet<string>,
  nearKeys: readonly string[],
): Promise<void> {
  const calls = await sites.deps.compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId(
    sites.state.tenantId,
    sites.state.runId,
  );
  if (calls === undefined) return;
  const keys = undoSiteOf(sites, { executionId }).execution.fingerprintKeys;
  const secrets = [keys?.current, keys?.previous].filter(
    (secret): secret is string => secret !== undefined,
  );
  const unread = calls.find(
    (call) =>
      call.executionId === executionId &&
      isSameVisit(call.step, step) &&
      call.status !== OutboundCallStatus.Failed &&
      isCallOfStep(call, stepKey, nearKeys, secrets) &&
      !readCalls.has(call.idempotencyKey),
  );
  if (unread !== undefined)
    // Stryker disable next-line StringLiteral: equivalent: leftToPerson only logs errorRecordOf(error).code ("Error"), never the message
    throw new Error(`step ${stepKey} has effect "${unread.name}" not read by its undo re-run`);
}

/** One owed undo: opened and kept; `undefined` for a step that ended its own way after the call was settled. */
async function openedFor(
  sites: OwedSites,
  { key, calls }: OwedStep,
  spent: (record: UsageRecord) => void,
): Promise<CompensationEntry | undefined> {
  const { deps, state, lease } = sites;
  // Stryker disable next-line OptionalChaining: equivalent: owedSteps only creates entries with at least one call
  const executionId = calls[0]?.executionId ?? state.runId;
  const steps = await cutOffStepsOf(sites, executionId);
  if (steps === undefined) throw new TypeError(`execution ${executionId} has no checkpoint`);
  const step = steps.get(key);
  if (step === undefined) return undefined;
  const parts = deps.compensation;
  const readCalls = new Set<string>();
  const entry = await completedForUndo(
    {
      ...undoSiteOf(sites, { executionId }),
      prices: sites.prices,
      parts,
      spent,
      onReadCalls: (keys) => {
        for (const id of keys) readCalls.add(id);
      },
    },
    step,
  );
  const nearKeys = [...steps]
    .filter(([, each]) => each.nodeId === step.nodeId && each.visitNumber === step.visitNumber)
    .map(([each]) => each);
  await assertNoUnreadEffects(sites, executionId, key, step, readCalls, nearKeys);
  // Stryker disable next-line OptionalChaining: equivalent: owedSteps already returned empty when deps.compensation is undefined
  parts?.registry.write(treeOf(state), [entry]);
  await keptEntries(deps, state, lease);
  return entry;
}

/** A call whose undo a person sees to, told in the log with why: a code, never a value. */
function leftToPerson(
  { deps, state }: TreeUndoSites,
  { name, callId, executionId = state.runId, undoOf }: KeptEffect,
  error: unknown,
): KeptEffect {
  deps.log.warn(
    "compensation.undo-not-learned",
    `call ${name} (${String(callId)}) of cancelled execution ${executionId} was carried out, and what undoes it could not be learned from its step ${String(undoOf)}: ${errorRecordOf(error).code}. Undo it by hand, then stop the execution (app.stop)`,
    { executionId, tenantId: state.tenantId },
  );
  return { name, callId, executionId, undoOf, needsUndoByHand: true };
}

/** Opens every undo the cancelled tree owes for calls carried out. */
export async function openedUndos(
  sites: OwedSites,
  known: readonly CompensationEntry[],
  unknown: readonly KeptEffect[],
): Promise<OpenedUndos> {
  const entries: CompensationEntry[] = [];
  const recordedByHand: KeptEffect[] = [];
  const byHand: KeptEffect[] = [];
  const usage: UsageRecord[] = [];
  const spent = (record: UsageRecord): void => void usage.push(record);
  for (const step of await owedSteps(sites, known, unknown, recordedByHand))
    try {
      const entry = await openedFor(sites, step, spent);
      if (entry !== undefined) entries.push(entry);
    } catch (error) {
      if (isHandedOver(error)) throw error;
      byHand.push(...step.calls.map((call) => leftToPerson(sites, call, error)));
    }
  const trees = sites.deps.compensation?.trees;
  if (byHand.length > 0 && trees !== undefined) {
    const tree = treeOf(sites.state);
    await keepUnknownEffects({ trees, tree }, tree.rootExecutionId, byHand);
  }
  return { entries, byHand: [...recordedByHand, ...byHand], usage };
}
