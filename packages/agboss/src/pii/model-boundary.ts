import { StepLocal } from "../core/step-local.js";
import { AIMessage, type BaseMessage, type ContentBlock } from "../langchain-adapter/messages.js";
import { isSealedThinking } from "../models/content.js";
import type { UsageRecord } from "../finops/usage.js";
import { keepingSpend } from "../finops/report-to-frame.js";
import type { PiiFinding } from "./masking.js";
import type { PiiPolicySet } from "./policy-set.js";
import { DetectionMode } from "./runtime-policy.js";
import { KeySurrogates } from "./key-surrogates.js";
import { maskedMessageOf, messageWithBlocks, messageWithKeys } from "./message-mask.js";
import { retokenisedText } from "./retokenised-text.js";
import { asRecord, mappedStrings } from "./strings.js";
import { revealedText, type PiiTokenMap } from "./tokens.js";

/**
 * The model boundary (#120 S38) — the only place PII is masked and revealed, both ways. Into the
 * model: every message of the request (instructions, memory, the input message, the moves and the
 * tool results) through the effective policies of that agent or router. Out of the model: the
 * move's text and every tool-call and answer-tool argument revealed right after parsing, before any
 * DTO validation — the scope, the checkpoint and every step's code carry real values. Signed or encrypted thinking
 * stays as the model wrote it, tokens and all: its provider checks it when it goes back. 0.1.3 revealed the signed one too, so
 * a value the execution knows goes back to its token there.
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
  ) {}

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
  maskedMessageOf(message, (text, isIncoming) => pass.text(text, isIncoming), true);

/** Signed thinking with the values 0.1.3 revealed in it as the tokens its model signed; encrypted thinking holds no text to change. */
const sealedAsSigned = (message: BaseMessage, tokens: PiiTokenMap): BaseMessage =>
  message instanceof AIMessage
    ? messageWithBlocks(message, (block) =>
        isSealedThinking(block) && typeof block.thinking === "string"
          ? { ...block, thinking: retokenisedText(block.thinking, tokens) }
          : block,
      )
    : message;

/**
 * The request through the policies; `known` = the execution's `piiTokens` so far, `declared` = the names of its tools' arguments, which
 * the model is sent anyway. A key of an object in it that a policy finds a value in has a surrogate (`KeySurrogates`); the messages given stay as they are.
 */
export async function maskForModel(
  set: PiiPolicySet,
  messages: readonly BaseMessage[],
  known: PiiTokenMap,
  cache: PiiMaskCache = {},
  declared: ReadonlySet<string> = new Set(),
): Promise<MaskedRequest> {
  if (set.isEmpty) return { messages, tokens: {}, cache: {}, blocked: [], usage: [] };
  const pass = new MaskingPass(set, known, cache);
  const keys = new KeySurrogates(set, pass, { known, cache, declared });
  const masked: BaseMessage[] = [];
  await keepingSpend(
    () => pass.usage,
    async () => {
      for (const message of messages) {
        const shown = await messageWithKeys(message, (value) => keys.shown(value));
        masked.push(await maskedMessage(shown, pass));
      }
    },
  );
  const { tokens, cached, blocked, usage } = pass;
  // after the whole request: a value may be found only behind the thinking that holds it
  const all = { ...known, ...tokens };
  const sent = masked.map((message) => sealedAsSigned(message, all));
  return { messages: sent, tokens, cache: cached, blocked, usage };
}

/** A move with its tokens replaced by their values, and the tokens no map knows (an invalid answer). */
export interface RevealedMove {
  readonly move: AIMessage;
  readonly unknownTokens: readonly string[];
}

/** The model's move with every known token revealed — its text and each call's arguments; sealed thinking as it came. */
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
      : move.content.map((block) =>
          isSealedThinking(block) ? block : (mappedStrings(block, reveal) as ContentBlock),
        );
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
      const one = await keepingSpend(
        () => usage,
        () => set.mask(text, tokens, DetectionMode.WithModel),
      );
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

/** The policies `mask` reads through; none for a reading made by hand. */
export const policiesOfReading = (mask: ModelReadingMask): PiiPolicySet | undefined =>
  readingSets.get(mask);

/**
 * The reading of the agent whose step runs now (#708): set around the work that may call such a
 * model on its behalf — its context-mode retrievals, its tool calls — and read where the call is
 * made (the reranking, loaded lazily), so no signature of a public contract carries it.
 */
const currentReading = new StepLocal<ModelReadingMask | typeof NO_POLICIES>();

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
