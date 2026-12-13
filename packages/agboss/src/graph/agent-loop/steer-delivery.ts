import { HumanMessage, type BaseMessage } from "../../langchain-adapter/messages.js";
import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import { currentFrame, rootFactsOf } from "../../flow/context/frame.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { PendingSteer } from "../../infrastructure/execution-steer.js";
import { neutralizedToolText } from "../../tools/index.js";
import { operatorDirectiveText, systemReminderBlock } from "../../prompts/agents.js";
import type { AsyncNode } from "../types.js";
import { keptReminderTokenOf, randomReminderToken, type AgentLoopDeps } from "./deps.js";
import type { SteerSeam } from "./steer-seam.js";
import type { AgentLoopStateType, AgentLoopUpdate } from "./state.js";
import { consumedSteerReported, instructionOf } from "./steer-consumed.js";

/**
 * An operator's directive read by an `@Agent` (#1529), at both of the loop's boundaries: before each model
 * call (`SteerPhase.Model`), and when a model call answered — text or an answer tool — while a directive for
 * this agent was waiting and the visit has a model call left (`Reply`, `Answer`): the answer is not taken,
 * the directive follows it and the loop calls the model again (never past `maxModelCalls`). The directive is
 * claimed under the call's own key (`<step key>#<phase>:<model calls>`), so a step replayed after a crash or
 * a takeover reads it again and no other call does; it reaches the model as a `<system-reminder>` with the
 * run's token, never who gave it. Loaded only for a tree that may be steered.
 */

/** Where in the loop a directive is read: part of the call key. */
enum SteerPhase {
  Model = "model",
  Reply = "reply",
  Answer = "answer",
}

/** The tree and the call key of the current step, or `undefined` outside a step (a unit runner). */
function siteOf(state: AgentLoopStateType, phase: SteerPhase) {
  const frame = currentFrame();
  if (frame === undefined) return undefined;
  const tree: ExecutionTree = {
    tenantId: frame.execution.tenant.tenantId,
    rootExecutionId: rootFactsOf(frame.execution).executionId,
  };
  const claimKey = `${frame.step.idempotencyKey}#${phase}:${String(state.modelCalls)}`;
  return { tree, claimKey, frame };
}

/** Whether the directive is this agent's: it names none, or it names it. */
const isFor = (steer: PendingSteer, agent: string): boolean =>
  steer.targetAgent === undefined || steer.targetAgent === agent;

/** How many times a claim is tried when another directive replaced the one read meanwhile. */
const CLAIM_TRIES = 3;

/**
 * The directive this call claims, or `undefined`: the pending one when it is this agent's and nobody else
 * claimed it — a replay of this very call claims it again. A directive replaced between the read and the
 * claim is read again, a few times.
 */
async function claimedFor(
  seam: SteerSeam,
  site: { readonly tree: ExecutionTree; readonly claimKey: string },
  agent: string,
): Promise<{ readonly steer: PendingSteer; readonly isFirst: boolean } | undefined> {
  for (let attempt = 0; attempt < CLAIM_TRIES; attempt += 1) {
    const pending = await seam.leases.pendingSteerOf(site.tree);
    if (pending === undefined || !isFor(pending, agent)) return undefined;
    if (pending.claimKey !== undefined && pending.claimKey !== site.claimKey) return undefined;
    const claim = await seam.leases.claimSteer(site.tree, pending.steerId, site.claimKey);
    if (claim !== undefined) return claim;
  }
  return undefined;
}

/** The directive as the model reads it: a trusted reminder under the run's token (minted when it has none). */
function reminderOf(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  instruction: string,
): { readonly message: BaseMessage; readonly token: string } {
  const kept = keptReminderTokenOf(state);
  const token = kept === "" ? (deps.reminderTokens ?? randomReminderToken)() : kept;
  const text = operatorDirectiveText(neutralizedToolText(instruction));
  return { message: new HumanMessage(systemReminderBlock(token, text)), token };
}

/** An agent's loop deps with the seam it reads directives through (`loop-graph.ts` wraps only a loop that has one). */
export type Steered = AgentLoopDeps & { readonly steering: SteerSeam };

/** What a delivered directive adds to the loop: its message and, when it minted one, the run's token. */
interface Delivered {
  readonly message: BaseMessage;
  readonly token: string;
}

/** Claims and reads the directive for this call, reporting its consumption once; `undefined` when none is this agent's. */
async function deliveredOf(
  state: AgentLoopStateType,
  deps: Steered,
  phase: SteerPhase,
): Promise<Delivered | undefined> {
  const seam = deps.steering;
  const site = siteOf(state, phase);
  if (site === undefined) return undefined;
  const claim = await claimedFor(seam, site, deps.agent.name);
  if (claim === undefined) return undefined;
  const instruction = instructionOf(seam, site.tree, claim.steer);
  if (claim.isFirst) await consumedSteerReported(seam, site, claim.steer, deps.agent.name);
  return reminderOf(state, deps, instruction);
}

/** The messages a loop node appends (never an overwrite: no loop node writes one). */
const messagesOf = (update: AgentLoopUpdate): readonly BaseMessage[] =>
  Array.isArray(update.messages) ? update.messages : [];

/** The update with the directive's message first and the run's token kept. */
const withDelivered = (
  update: AgentLoopUpdate,
  delivered: Delivered,
  state: AgentLoopStateType,
): AgentLoopUpdate => ({
  ...update,
  messages: [delivered.message, ...messagesOf(update)],
  ...(delivered.token === keptReminderTokenOf(state) ? {} : { reminderToken: delivered.token }),
});

/** The model node with the directive read first: the model reads it in this very call. */
export async function steeredModelCall(
  node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  state: AgentLoopStateType,
  config: RunnableConfig | undefined,
  deps: Steered,
): Promise<AgentLoopUpdate> {
  const delivered = await deliveredOf(state, deps, SteerPhase.Model);
  if (delivered === undefined) return node(state, config);
  const seen: AgentLoopStateType = {
    ...state,
    messages: [...state.messages, delivered.message],
    reminderToken: delivered.token,
  };
  return withDelivered(await node(seen, config), delivered, state);
}

/**
 * The reply or answer node, then — when it took an answer while a directive for this agent waits and the
 * visit has a model call left — the answer set aside: what the node said goes to the model with the
 * directive after it, and the loop calls the model again.
 */
async function steeredAnswer(
  node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  state: AgentLoopStateType,
  config: RunnableConfig | undefined,
  deps: Steered,
  phase: SteerPhase.Reply | SteerPhase.Answer,
): Promise<AgentLoopUpdate> {
  const update = await node(state, config);
  // a node that took no answer (an invalid one goes back to the model) leaves `reply` unset
  if (typeof update.reply !== "string" || state.modelCalls >= deps.agent.limits.modelCalls)
    return update;
  const delivered = await deliveredOf(state, deps, phase);
  if (delivered === undefined) return update;
  return {
    messages: [...messagesOf(update), delivered.message],
    move: null,
    reply: null,
    ...(delivered.token === keptReminderTokenOf(state) ? {} : { reminderToken: delivered.token }),
  };
}

/** The reply node (a text answer) under `steeredAnswer`. */
export const steeredReplyCall = (
  node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  state: AgentLoopStateType,
  config: RunnableConfig | undefined,
  deps: Steered,
): Promise<AgentLoopUpdate> => steeredAnswer(node, state, config, deps, SteerPhase.Reply);

/** The answer node (an answer tool) under `steeredAnswer`. */
export const steeredAnswerCall = (
  node: AsyncNode<AgentLoopStateType, AgentLoopUpdate>,
  state: AgentLoopStateType,
  config: RunnableConfig | undefined,
  deps: Steered,
): Promise<AgentLoopUpdate> => steeredAnswer(node, state, config, deps, SteerPhase.Answer);
