import { undoOf } from "../../flow/analyse/compensation.js";
import { idempotencyKeyOf } from "../../flow/context/idempotency.js";
import type { CutOffStep } from "../../flow/runtime/compensation/completed-step.js";
import {
  keepUnknownEffects,
  unknownEffectsOf,
  type KeptEffect,
} from "../../flow/runtime/compensation/unknown-effects.js";
import { cutOffByCancelKey } from "../../flow/runtime/unknown-calls.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { GraphDeps } from "../../graph/deps.js";
import { callKeyDigestUnder } from "../../infrastructure/business-key-digest.js";
import type { OutboundCallRecord } from "../../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call-status.js";
import { HELD_AT_STEP, TOLD_TO_STOP } from "../remote/effects-under-way.js";
import { treeOf } from "../tree-ends.js";
import { cutOffStepsOf } from "./cut-off-steps.js";
import { undoSiteOf, type TreeUndoSites } from "./tree-undo-sites.js";

/**
 * The calls an undo of a cancelled tree depends on, by what the stores hold of them (#1843). A step writes its calls in doubt
 * into the tree's list as it ends, and that write may fail: the list alone never says that nothing is owed. So the end of the
 * tree reads the calls themselves, and lists each whose step was cut off and has an undo. When an execution's checkpoint is
 * missing, a call (root or child) that may have an undo is listed as `needsUndoByHand` (never passing for nothing owed, never
 * hanging the tree); hold-policy notices and calls without an undo owe nothing. A store that does not answer still rejects,
 * and whoever takes the tree next looks again.
 */

/** Whether nobody knew how the call ended when its step did: it is pending, or an operator said since that it was carried out. */
const wasInDoubt = ({ status, settlement }: OutboundCallRecord): boolean =>
  status === OutboundCallStatus.Pending ||
  (status === OutboundCallStatus.Completed && settlement?.outcome === "executed");

/** Whether the call was answered normally (not settled by hand). */
const wasAnswered = ({ status, settlement }: OutboundCallRecord): boolean =>
  status === OutboundCallStatus.Completed && settlement === undefined;

/** A hold-policy escalation notice row is no workflow action's call: it has no undo. */
const isHoldNotice = ({ name, step }: OutboundCallRecord): boolean =>
  name === "hold-notice" && step.nodeId === "hold-policy";

/** Child workflow deps of `deps` that can be searched for `workflow`. */
function childGraphsOf(deps: GraphDeps<string>): readonly GraphDeps<string>[] {
  const children: GraphDeps<string>[] = [];
  for (const node of deps.graph.nodes.values()) {
    if (node.kind !== ComponentKind.Workflow) continue;
    const child = deps.childDepsOf?.(node.component);
    if (child !== undefined) children.push(child);
  }
  return children;
}

/** Finds the graph deps of `workflow` in the tree; root deps when no workflow name is recorded. */
function workflowDepsOf(
  deps: GraphDeps<string>,
  workflow: string | undefined,
  seen = new Set<string>(),
): GraphDeps<string> | undefined {
  if (workflow === undefined || deps.config.name === workflow) return deps;
  if (seen.has(deps.config.name)) return undefined;
  seen.add(deps.config.name);
  for (const child of childGraphsOf(deps)) {
    const found = workflowDepsOf(child, workflow, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether `call` belongs to an action that may have an undo when its checkpoint is missing. */
function mayHaveUndo(deps: TreeUndoSites["deps"], call: OutboundCallRecord): boolean {
  const owner = workflowDepsOf(deps, call.workflow);
  const node = owner?.graph.nodes.get(call.step.nodeId);
  if (node === undefined) return true;
  return undoOf(node.component) !== undefined;
}

/** Marks a call whose checkpoint is missing for a person to check and logs why (ids only). */
function missingCheckpointEffect(
  { deps, state }: TreeUndoSites,
  executionId: string,
  call: OutboundCallRecord,
): KeptEffect {
  deps.log.warn(
    "compensation.undo-not-learned",
    `call ${call.name} (${call.idempotencyKey}) of cancelled execution ${executionId} has no checkpoint to learn what undoes it: missing-checkpoint. Undo it by hand, then stop (app.stop) or lift the hold (app.liftHold)`,
    { executionId, tenantId: state.tenantId },
  );
  return { name: call.name, callId: call.idempotencyKey, executionId, needsUndoByHand: true };
}

/**
 * The keys of the steps that may have made the call. Its record does not say which item of a launch it is of: its own key
 * does, unless it was sent under a business key, and then each item is asked. Tries the current and previous secret (#825).
 */
function stepsOf(
  { tenantId, name, idempotencyKey, step }: OutboundCallRecord,
  steps: ReadonlyMap<string, CutOffStep>,
  secrets: readonly string[],
): readonly string[] {
  const near = [...steps]
    .filter(
      ([, { node, nodeId, visitNumber }]) =>
        nodeId === step.nodeId &&
        visitNumber === step.visitNumber &&
        undoOf(node.component) !== undefined,
    )
    .map(([key]) => key);
  if (near.length < 2 || secrets.length === 0) return near;
  const own = near.filter((key) =>
    secrets.some(
      (secret) =>
        callKeyDigestUnder(secret, { tenantId, name, idempotencyKey: key }) === idempotencyKey,
    ),
  );
  return own.length === 0 ? near : own;
}

async function hasCutOffMark(
  sites: TreeUndoSites,
  executionId: string,
  call: OutboundCallRecord,
): Promise<boolean> {
  const trees = sites.deps.compensation?.trees;
  if (trees === undefined) return false;
  const stepKey = idempotencyKeyOf({
    executionId,
    nodeId: call.step.nodeId,
    visitNumber: call.step.visitNumber,
  });
  return (await trees.findByIdInTree(treeOf(sites.state), cutOffByCancelKey(stepKey))) === true;
}

/** Whether an answered call's step was cut off rather than failing by its own error. */
async function isAnsweredOwed(
  sites: TreeUndoSites,
  step: CutOffStep | undefined,
  undoOf: string,
): Promise<boolean> {
  if (step?.errorWrite === undefined) return true;
  const { name } = step.errorWrite;
  if (TOLD_TO_STOP.has(name) || HELD_AT_STEP.has(name)) return true;
  const trees = sites.deps.compensation?.trees;
  if (trees === undefined) return false;
  return (await trees.findByIdInTree(treeOf(sites.state), cutOffByCancelKey(undoOf))) === true;
}

async function owedEffectsForCall(
  sites: TreeUndoSites,
  executionId: string,
  call: OutboundCallRecord,
  steps: ReadonlyMap<string, CutOffStep>,
  secrets: readonly string[],
): Promise<readonly KeptEffect[]> {
  const candidates = stepsOf(call, steps, secrets);
  if (wasInDoubt(call))
    return candidates.map((undoOf) => ({
      ...{ name: call.name, callId: call.idempotencyKey, executionId, undoOf },
    }));
  const owed: KeptEffect[] = [];
  for (const undoOf of candidates)
    if (await isAnsweredOwed(sites, steps.get(undoOf), undoOf))
      owed.push({ name: call.name, callId: call.idempotencyKey, executionId, undoOf });
  return owed;
}

/** The recorded calls of one execution an undo depends on, and any that lack a checkpoint. */
async function owedIn(
  sites: TreeUndoSites,
  executionId: string,
  calls: readonly OutboundCallRecord[],
): Promise<{ readonly owed: readonly KeptEffect[]; readonly byHand: readonly KeptEffect[] }> {
  const steps = await cutOffStepsOf(sites, executionId);
  if (steps === undefined) {
    // nothing is kept of any execution: none is continued after its pass, and none is undone after it
    if (sites.deps.pause === undefined) return { owed: [], byHand: [] };
    const byHand: KeptEffect[] = [];
    for (const call of calls) {
      if (!mayHaveUndo(sites.deps, call)) continue;
      if (wasInDoubt(call) || (await hasCutOffMark(sites, executionId, call)))
        byHand.push(missingCheckpointEffect(sites, executionId, call));
    }
    return { owed: byHand, byHand };
  }
  const keys = undoSiteOf(sites, { executionId }).execution.fingerprintKeys;
  const secrets = [keys?.current, keys?.previous].filter(
    (secret): secret is string => secret !== undefined,
  );
  const owed: KeptEffect[] = [];
  for (const call of calls)
    owed.push(...(await owedEffectsForCall(sites, executionId, call, steps, secrets)));
  return { owed, byHand: [] };
}

/** Lists the calls the tree's undo depends on that no list names yet; returns any marked `needsUndoByHand`. */
export async function recordedCallsListed(sites: TreeUndoSites): Promise<readonly KeptEffect[]> {
  const { trees, outboundCalls } = sites.deps.compensation ?? {};
  if (trees === undefined || outboundCalls === undefined) return [];
  const tree = treeOf(sites.state);
  const at = { trees, tree };
  const { effects } = await unknownEffectsOf(at);
  const listed = new Set(effects.map(({ callId }) => callId));
  const calls = await outboundCalls.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  const inDoubt = calls.filter(
    (call) =>
      (wasInDoubt(call) || wasAnswered(call)) &&
      !isHoldNotice(call) &&
      !listed.has(call.idempotencyKey),
  );
  const byHand: KeptEffect[] = [];
  for (const executionId of new Set(inDoubt.map((call) => call.executionId))) {
    const ofIt = inDoubt.filter((call) => call.executionId === executionId);
    const found = await owedIn(sites, executionId, ofIt);
    if (found.owed.length > 0) await keepUnknownEffects(at, executionId, found.owed);
    byHand.push(...found.byHand);
  }
  return byHand;
}
