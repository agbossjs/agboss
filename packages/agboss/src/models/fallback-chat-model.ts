import { ConfigError } from "../core/error-families/config-errors.js";
import {
  type BaseLanguageModelInput,
  BaseChatModel,
  type BaseChatModelCallOptions,
  type BindToolsInput,
  ChatGenerationChunk,
  type ChatResult,
} from "../langchain-adapter/models.js";
import type { CallbackManagerForLLMRun, Runnable } from "../langchain-adapter/runnables.js";
import type { AIMessageChunk, BaseMessage } from "../langchain-adapter/messages.js";
import { currentShadowRun } from "../experiments/shadow-run.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import type { ModelCost } from "./cost.js";
import { hasCallerLeft, isFailoverError } from "./failover-error.js";
import { markedFallbackMessage, messagesForDialect, writtenBy } from "./fallback.js";
import { withFailoverTrace, type EarlierShare } from "./transport/stream-partial.js";
import { failedChainOf, sharesOf, streamedSharesOf } from "./fallback-shares.js";
import { originalErrorOf } from "./transport/failed-call.js";
import {
  isCircuitOpen,
  isStreamFailover,
  markedChunk,
  streamedAnswer,
  type Told,
} from "./fallback-stream.js";
import { discardStreamedText } from "./stream-discard.js";

/** One provider a call falls back to: its chat model, the model it is asked for, its prices. */
export interface FallbackTarget {
  readonly chatModel: () => BaseChatModel;
  /** The fallback's model for the primary's (`fallback.models`, a role it shares, else the same name). */
  readonly model: string;
  readonly cost: ModelCost | undefined;
  /** The fallback provider's `name`: the call it answers is recorded under it (#1399). */
  readonly provider: string;
  /** Its driver's protocol (`anthropic`, `openai-compatible`, …): what is sent to it is what its dialect reads. */
  readonly dialect?: string | undefined;
}

/** What a primary chat model with a fallback chain is made of. */
export interface FallbackChatModelParts {
  readonly primary: BaseChatModel;
  /** The primary's driver protocol, as `FallbackTarget.dialect`. */
  readonly primaryDialect?: string | undefined;
  /** The primary's breaker, when it has a policy: open, its calls go to the chain untried. */
  readonly breaker?: CircuitBreaker;
  /** The chain after the primary, in order: the first that answers serves the call. */
  readonly hops: readonly FallbackTarget[];
  /**
   * Told before each hop is asked (`onModelFallback`), with the failure that sent the call there —
   * none when the primary's breaker was open; never fails the call (the listener's own errors are its).
   */
  readonly onHop?: (hop: FallbackTarget, after: unknown) => Promise<void>;
}

/**
 * A provider's chat model with its fallback chain (#202, at the chat model since #385 — so HTTP and
 * transport providers fall back to each other either way): while the primary's breaker is open, or
 * when a call fails for the provider's own reasons after its retries, the call goes to the next
 * provider of the chain as its mapped model, and its answer is marked so it is accounted under that
 * provider, model and prices. A streamed call falls back on an open breaker (#1311b), down the same chain.
 */
export class FallbackChatModel extends BaseChatModel {
  constructor(
    private readonly parts: FallbackChatModelParts,
    private readonly tools: readonly BindToolsInput[] = [],
    private readonly binding: Partial<BaseChatModelCallOptions> = {},
  ) {
    super({});
  }

  /** The primary's breaker is open: its calls are not tried — a shadow run's (#1665) is, and is shed there, never carried on. */
  async #isOpen(): Promise<boolean> {
    return currentShadowRun() === undefined && (await this.parts.breaker?.isOpen()) === true;
  }

  _llmType(): string {
    return "agboss-fallback";
  }

  /** The tools and their binding (#649: `parallel_tool_calls`), passed on to whichever model answers. */
  override bindTools(
    tools: BindToolsInput[],
    binding: Partial<BaseChatModelCallOptions> = {},
  ): FallbackChatModel {
    return new FallbackChatModel(this.parts, tools, binding);
  }

  /** The chat model with the bound tools. */
  private boundOf(model: BaseChatModel): Runnable<BaseLanguageModelInput, AIMessageChunk> {
    const bound =
      this.tools.length === 0 ? model : model.bindTools?.([...this.tools], this.binding);
    if (bound === undefined)
      throw new ConfigError.ModelProvider({
        message: "the fallback's chat model cannot call tools",
      });
    return bound;
  }

  /**
   * One call of a chat model of `dialect` with the bound tools: sent the thinking its dialect wrote, its own marked.
   * Untraced: this model's run is the call's.
   */
  private async callOf(
    model: BaseChatModel,
    dialect: string | undefined,
    messages: BaseMessage[],
    signal?: AbortSignal,
  ): Promise<BaseMessage> {
    const answer = await this.boundOf(model).invoke(messagesForDialect(messages, dialect), {
      callbacks: [],
      ...(signal === undefined ? {} : { signal }),
    });
    return writtenBy(answer, dialect);
  }

  /** `callOf`, streamed: `told` says what text of it went out. */
  private async streamOf(
    model: BaseChatModel,
    dialect: string | undefined,
    messages: BaseMessage[],
    runManager: CallbackManagerForLLMRun | undefined,
    signal: AbortSignal | undefined,
    told: Told,
  ): Promise<AIMessageChunk> {
    const sent = messagesForDialect(messages, dialect);
    const answer = await streamedAnswer(this.boundOf(model), sent, runManager, signal, told);
    return writtenBy(answer, dialect);
  }

  /** Tells the listener the call goes to `hop`; what the listener throws is not the call's failure. */
  async #told(hop: FallbackTarget, after: unknown): Promise<void> {
    try {
      await this.parts.onHop?.(hop, originalErrorOf(after));
    } catch {
      // an observer's own failure is its manager's to report; the call goes on
    }
  }

  /**
   * The call served by the first of the chain that answers; the last one's error when none does. What each provider
   * before it was billed before it failed goes with the answer, or with the error (review 0.1.4 H4).
   */
  private async viaFallback(
    messages: BaseMessage[],
    signal: AbortSignal | undefined,
    failed?: unknown,
  ): Promise<BaseMessage> {
    const earlier: EarlierShare[] = [...sharesOf(failed)];
    let last = failed;
    for (const hop of this.parts.hops) {
      await this.#told(hop, last);
      try {
        const answer = await this.callOf(hop.chatModel(), hop.dialect, messages, signal);
        return markedFallbackMessage(answer, hop, earlier);
      } catch (error) {
        last = failedChainOf(error, hop, earlier);
        if (!isFailoverError(error, signal)) throw last;
        earlier.push(...sharesOf(error, hop));
      }
    }
    throw last;
  }

  private async answerOf(messages: BaseMessage[], signal?: AbortSignal): Promise<BaseMessage> {
    if (await this.#isOpen()) return this.viaFallback(messages, signal);
    try {
      return await this.callOf(this.parts.primary, this.parts.primaryDialect, messages, signal);
    } catch (error) {
      // the primary is down: its breaker open (or half-open with every probe taken), or the call
      // failed after its retries — the fallback answers, once, so nothing is charged twice
      if (!isFailoverError(error, signal)) throw error;
      return this.viaFallback(messages, signal, error);
    }
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
  ): Promise<ChatResult> {
    const message = await this.answerOf(messages, options.signal);
    return { generations: [{ text: message.text, message }] };
  }

  /**
   * The streamed answer of the first of the chain that gives one, marked as that hop's (accounted under its provider,
   * model and prices), with what the providers before it spent. The text a failed hop had told is retracted before
   * the next one is asked. When none answers, the error says who was serving last and what the earlier ones had
   * spent (#1399): the spend is recorded under them, not the primary.
   */
  private async streamedViaFallback(
    messages: BaseMessage[],
    runManager: CallbackManagerForLLMRun | undefined,
    signal: AbortSignal | undefined,
    shares: readonly EarlierShare[] = [],
    failed?: unknown,
  ): Promise<AIMessageChunk> {
    const { hops } = this.parts;
    const earlier: EarlierShare[] = [...shares];
    let last = failed;
    for (const [index, hop] of hops.entries()) {
      await this.#told(hop, last);
      const told = { text: false, chars: 0 };
      try {
        const answer = await this.streamOf(
          hop.chatModel(),
          hop.dialect,
          messages,
          runManager,
          signal,
          told,
        );
        return markedChunk(answer, hop, earlier);
      } catch (error) {
        if (index === hops.length - 1 || !isStreamFailover(error, signal))
          throw withFailoverTrace(error, { server: hop, earlier });
        if (told.text) await discardStreamedText(runManager, error);
        earlier.push(...streamedSharesOf(error, told, hop));
        last = error;
      }
    }
    throw new ConfigError.ModelProvider({ message: "the fallback chain is empty" });
  }

  /**
   * The streamed call (#1005): the primary's tokens, or — its breaker open — the chain's. A
   * primary that dies and opens its breaker is answered by the fallback from the start: before any text
   * it is transparent, after text went out a `StreamEventKind.Discarded` event says it is void.
   */
  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const { signal } = options;
    const { primary, primaryDialect } = this.parts;
    const told = { text: false, chars: 0 };
    const answered = async (): Promise<AIMessageChunk> => {
      if (await this.#isOpen()) {
        return this.streamedViaFallback(messages, runManager, signal);
      }
      try {
        return await this.streamOf(primary, primaryDialect, messages, runManager, signal, told);
      } catch (error) {
        // a failure that opened the breaker is answered by the fallback, whether text went out or
        // not (#1311b): before any text it is transparent, after it the text is retracted below
        const opened = !hasCallerLeft(signal) && (isCircuitOpen(error) || (await this.#isOpen()));
        if (!opened) throw error;
        if (told.text) await discardStreamedText(runManager, error);
        // the primary billed what it streamed before it died: its shares, recorded under it (#1399)
        const shares = streamedSharesOf(error, told);
        return this.streamedViaFallback(messages, runManager, signal, shares, error);
      }
    };
    const message = await answered();
    yield new ChatGenerationChunk({ message, text: message.text });
  }
}
