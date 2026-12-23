import { AsyncLocalStorage } from "node:async_hooks";
import { AIMessage, type BaseMessage, type MessageContent } from "../langchain-adapter/messages.js";
import type { UsageRecord } from "../finops/usage.js";
import type { PiiFinding } from "./masking.js";
import type { PiiPolicySet } from "./policy-set.js";
import { DetectionMode } from "./runtime-policy.js";
import { maskedMessageOf, objectsOf } from "./message-mask.js";
import { freeKeysOf } from "./object-keys.js";
import { asRecord, mappedStrings } from "./strings.js";
import { revealedText, type PiiTokenMap } from "./tokens.js";

/**
 * The model boundary (#120 S38) — the only place PII is masked and revealed, both ways. Into the
 * model: every message of the request (instructions, memory, the input message, the moves and the
 * tool results) through the effective policies of that agent or router. Out of the model: the
 * move's text and every tool-call and answer-tool argument revealed right after parsing, before any
 * DTO validation — the scope, the checkpoint and every step's code carry real values.
 */

/**
 * Texts already masked in this agent's loop (its `piiMasked` channel): the masked form by the role
 * and the keyed digest of the text (`PiiPolicySet.maskCacheKeyOf`, #1269) — the conversation is
 * masked whole for every call, each text searched (and its model detection paid) once.
 */
export type PiiMaskCache = Readonly<Record<string, string>>;

/** A request as the model sees it, the tokens it introduced, what a block rule matched and the cost. */
export interface MaskedRequest {
  readonly messages: readonly BaseMessage[];
  readonly tokens: Readonly<Record<string, string>>;
  /** The texts this request masked for the first time (the loop's `piiMasked`). */
  readonly cache: PiiMaskCache;
  /** Blocked values in what came in (instructions, memory, input, tool results) — refused. */
  readonly blocked: readonly PiiFinding[];
  readonly usage: readonly UsageRecord[];
}

/** One pass over the texts of a request: their tokens, blocked values and spend. */
class MaskingPass {
  readonly tokens: Record<string, string> = {};
  readonly blocked: PiiFinding[] = [];
  readonly usage: UsageRecord[] = [];
  readonly cached: Record<string, string> = {};

  constructor(
    private readonly set: PiiPolicySet,
    private readonly known: PiiTokenMap,
    private readonly cache: PiiMaskCache,
    private readonly declared: ReadonlySet<string>,
  ) {}

  /** Refuses the request for a key of `value` that holds a value; a clean one is remembered as a masked text is, so it is searched once. */
  async keys(value: unknown): Promise<void> {
    for (const key of freeKeysOf(value, this.declared)) {
      const known = this.set.maskCacheKeyOf(key, false);
      if ((this.cache[known] ?? this.cached[known]) === key) continue;
      const { findings, usage } = await this.set.findInKey(key);
      this.usage.push(...usage);
      this.blocked.push(...findings);
      if (findings.length === 0) this.cached[known] = key;
    }
  }

  async text(text: string, isIncoming: boolean): Promise<string> {
    const key = this.set.maskCacheKeyOf(text, isIncoming);
    const hit = this.cache[key] ?? this.cached[key];
    if (hit !== undefined) return hit;
    const { masked, usage } = await this.set.mask(
      text,
      { ...this.known, ...this.tokens },
      DetectionMode.WithModel,
    );
    Object.assign(this.tokens, masked.tokens);
    this.usage.push(...usage);
    if (isIncoming) this.blocked.push(...masked.blocked);
    if (!isIncoming || masked.blocked.length === 0) this.cached[key] = masked.text;
    return masked.text;
  }
}

const maskedMessage = (message: BaseMessage, pass: MaskingPass): Promise<BaseMessage> =>
  maskedMessageOf(message, (text, isIncoming) => pass.text(text, isIncoming));

const NO_NAMES: ReadonlySet<string> = new Set();

/**
 * The request through the policies; `known` = the execution's `piiTokens` so far, `declared` = the names of its tools' arguments, which
 * the model is sent anyway. A key of an object in it that a policy finds a value in is `blocked`: it cannot be masked.
 */
export async function maskForModel(
  set: PiiPolicySet,
  messages: readonly BaseMessage[],
  known: PiiTokenMap,
  cache: PiiMaskCache = {},
  declared: ReadonlySet<string> = NO_NAMES,
): Promise<MaskedRequest> {
  if (set.isEmpty) return { messages, tokens: {}, cache: {}, blocked: [], usage: [] };
  const pass = new MaskingPass(set, known, cache, declared);
  const masked: BaseMessage[] = [];
  for (const message of messages) {
    for (const value of objectsOf(message)) await pass.keys(value);
    masked.push(await maskedMessage(message, pass));
  }
  const { tokens, cached, blocked, usage } = pass;
  return { messages: masked, tokens, cache: cached, blocked, usage };
}

/** A move with its tokens replaced by their values, and the tokens no map knows (an invalid answer). */
export interface RevealedMove {
  readonly move: AIMessage;
  readonly unknownTokens: readonly string[];
}

/** The model's move with every known token revealed — its text and each call's arguments. */
export function revealFromModel(move: AIMessage, tokens: PiiTokenMap): RevealedMove {
  const unknownTokens: string[] = [];
  const reveal = (text: string): string => {
    const revealed = revealedText(text, tokens);
    unknownTokens.push(...revealed.unknownTokens);
    return revealed.text;
  };
  const toolCalls = (move.tool_calls ?? []).map((call) => ({
    ...call,
    args: asRecord(mappedStrings(call.args, reveal)),
  }));
  const content =
    typeof move.content === "string"
      ? reveal(move.content)
      : (mappedStrings(move.content, reveal) as MessageContent);
  const invalid = (move.invalid_tool_calls ?? []).map((call) =>
    call.args === undefined ? call : { ...call, args: reveal(call.args) },
  );
  return {
    move: new AIMessage({
      content,
      tool_calls: toolCalls,
      ...(invalid.length === 0 ? {} : { invalid_tool_calls: invalid }),
    }),
    unknownTokens: [...new Set(unknownTokens)],
  };
}

/** A text a model reads (a router's input), masked; its new tokens and what the masking cost. */
export interface MaskedModelText {
  readonly text: string;
  readonly tokens: Readonly<Record<string, string>>;
  readonly usage: readonly UsageRecord[];
}

/**
 * One text into a model through the policies (a router's request): a `block` value in it
 * fails the execution with `PiiError.Refused`.
 */
export async function maskedModelText(
  set: PiiPolicySet,
  text: string,
  known: PiiTokenMap,
): Promise<MaskedModelText> {
  const { masked, usage } = await set.mask(text, known, DetectionMode.WithModel);
  const refused = await set.refusalError(masked.blocked, usage);
  if (refused !== undefined) throw refused;
  return { text: masked.text, tokens: masked.tokens, usage };
}

/**
 * A model the framework calls on behalf of an agent (#708: the LLM reranker of its knowledge base)
 * reads what it reads as the agent's own model would: through the agent's PII policies, with its
 * execution's sensitive values and key. A block rule in a text refuses it (`PiiError.Refused`) — what
 * the agent's boundary does with the same text — so the value never reaches that model. Its answer
 * needs no reveal when it names no value (a ranking by numbers).
 */

/**
 * The texts as the model reads them, the tokens they hold (to reveal an answer that names one) and
 * what masking them cost (a model detector's calls).
 */
export interface MaskedReading {
  readonly texts: readonly string[];
  readonly tokens: PiiTokenMap;
  readonly usage: readonly UsageRecord[];
}

/** Masks texts for a model read on behalf of an agent; throws `PiiError.Refused` on a block rule. */
export type ModelReadingMask = (texts: readonly string[]) => Promise<MaskedReading>;

/** The policies each reading masks through (#1713): what an embedding of the same work reads by. */
const readingSets = new WeakMap<ModelReadingMask, PiiPolicySet>();

/** The reading through `set` (`known`: the execution's tokens so far); none without policies. */
export function modelReadingMaskOf(
  set: PiiPolicySet | undefined,
  known: PiiTokenMap = {},
): ModelReadingMask | undefined {
  if (set === undefined || set.isEmpty) return undefined;
  const mask: ModelReadingMask = async (texts) => {
    const usage: UsageRecord[] = [];
    const masked: string[] = [];
    let tokens: PiiTokenMap = known;
    for (const text of texts) {
      const one = await set.mask(text, tokens, DetectionMode.WithModel);
      usage.push(...one.usage);
      tokens = { ...tokens, ...one.masked.tokens };
      const refused = await set.refusalError(one.masked.blocked, usage);
      if (refused !== undefined) throw refused;
      masked.push(one.masked.text);
    }
    return { texts: masked, tokens, usage };
  };
  readingSets.set(mask, set);
  return mask;
}

/**
 * The reading of the agent whose step runs now (#708): set around the work that may call such a
 * model on its behalf — its context-mode retrievals, its tool calls — and read where the call is
 * made (the reranking, loaded lazily), so no signature of a public contract carries it.
 */
const currentReading = new AsyncLocalStorage<ModelReadingMask | typeof NO_POLICIES>();

/** A reading whose policies are none (#1713): an agent that excluded them all — never "no reading". */
const NO_POLICIES = Symbol("no PII policies");

/** Runs `work` with `mask` as the current reading; `undefined`: read, under no policy. */
export const withModelReading = <TResult>(
  mask: ModelReadingMask | undefined,
  work: () => Promise<TResult>,
): Promise<TResult> => currentReading.run(mask ?? NO_POLICIES, work);

/** The reading of the agent whose work runs now; none outside one (a unit runner, a contract). */
export const modelReadingNow = (): ModelReadingMask | undefined => {
  const mask = currentReading.getStore();
  return mask === NO_POLICIES ? undefined : mask;
};

/**
 * The policies of the reading of the work that runs now, for an embedding of it (#1713): `null` when
 * that work reads under no policy (an agent that excluded them all), `undefined` when no reading is set
 * (the caller takes the application's own policies then, never none).
 */
export const readingPoliciesNow = (): PiiPolicySet | null | undefined => {
  const mask = currentReading.getStore();
  if (mask === NO_POLICIES) return null;
  return mask === undefined ? undefined : readingSets.get(mask);
};
