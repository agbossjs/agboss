import type { RunnableConfig } from "../../langchain-adapter/runnables.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import { StreamDiscardReason, StreamEventKind, type StreamStep } from "../types.js";
import type { RunStream } from "./run-stream.js";
import { Trimmer } from "./trim.js";
import type { AttemptTap } from "./stream-tap.js";
import { Unmasker } from "./unmask.js";

/**
 * What an agent's visit streams (#1006): one `AgentStream` per visit, one `AttemptStream` per model
 * call of it. Text goes to the sink at once, unless the agent has a blocking output check (a PII
 * policy with a block rule, an output guardrail): then it is held — never on the wire — until the
 * visit's checks passed (`release`), and a rejected attempt's text is dropped without a trace.
 */

/** Where a visit is: the step key without its attempt. */
export type StepSite = Omit<StreamStep, "attempt">;

/** The text of one model call, from its first token to its end or its retraction. */
export class AttemptStream {
  #emitted = false;
  #discarded = false;
  #released = false;
  readonly #held: string[] = [];
  readonly #tokens: PiiTokenMap | undefined;
  #unmask: Unmasker | undefined;
  #trim = new Trimmer();
  #tap: AttemptTap | undefined;

  /** `tokens`: the run's PII tokens, set when the agent's model reads through PII policies. */
  constructor(
    private readonly step: StreamStep,
    private readonly sink: RunStream,
    readonly isHeld: boolean,
    tokens: PiiTokenMap | undefined,
  ) {
    this.#tokens = tokens;
    this.#unmask = tokens === undefined ? undefined : new Unmasker(tokens);
    this.#tap = sink.tap?.attempt(step, isHeld);
  }

  /**
   * The model answers again from the start inside this call (a fallback, #1005): what reached the
   * consumer is retracted, what was held dropped, and the new text streams as this attempt's.
   */
  restart(reason: StreamDiscardReason): void {
    this.discard(reason);
    this.#tap = this.sink.tap?.attempt(this.step, this.isHeld);
    this.#discarded = false;
    this.#released = false;
    this.#emitted = false;
    this.#unmask = this.#tokens === undefined ? undefined : new Unmasker(this.#tokens);
    this.#trim = new Trimmer();
  }

  /** One token of the model's text, revealed and trimmed as the reply will be (#1007). */
  push(token: string): void {
    this.#tap?.push(token);
    this.#show(this.#unmask?.push(token) ?? token);
  }

  /** The model call ended: what was held back for a possible token is text now. */
  end(): void {
    this.#tap?.end();
    this.#show(this.#unmask?.end() ?? "");
    this.#trim.end();
  }

  #show(text: string): void {
    const shown = this.#trim.push(text);
    if (this.#discarded || shown === "") return;
    if (this.isHeld) {
      this.#held.push(shown);
      return;
    }
    this.#emitted = true;
    this.sink.emit({ kind: StreamEventKind.TextDelta, delta: shown, step: this.step });
  }

  /** Retracts the attempt: what reached the consumer is discarded, what was held is dropped. */
  discard(reason: StreamDiscardReason): void {
    if (this.#discarded) return;
    this.#discarded = true;
    this.#tap?.discard(reason);
    this.#held.length = 0;
    if (this.#emitted) this.sink.emit({ kind: StreamEventKind.Discarded, step: this.step, reason });
  }

  /**
   * The held text, now that the visit's checks passed (a retracted attempt holds none). `finalText` is
   * the answer as the checks read it — masked by the agent's PII policies: a held attempt goes out as
   * that one text, never as the model's own tokens revealed (#1311b). Only a held attempt has anything to
   * replace: what is not held has gone out already.
   */
  release(finalText?: string): void {
    if (this.#released) return;
    this.#released = true;
    if (!this.#discarded) this.#tap?.release(finalText);
    const held = this.#held.splice(0);
    const parts = this.isHeld && finalText !== undefined && !this.#discarded ? [finalText] : held;
    for (const part of parts) {
      if (part === "") continue;
      this.#emitted = true;
      this.sink.emit({ kind: StreamEventKind.TextDelta, delta: part, step: this.step });
    }
  }
}

/** The stream of one agent visit. */
export class AgentStream {
  #last: AttemptStream | undefined;

  constructor(
    private readonly sink: RunStream,
    private readonly site: StepSite,
    private readonly isHeld: boolean,
  ) {}

  /** The next model call of the visit, `attempt` from 1. */
  begin(attempt: number, tokens?: PiiTokenMap): AttemptStream {
    const stream = new AttemptStream({ ...this.site, attempt }, this.sink, this.isHeld, tokens);
    this.#last = stream;
    return stream;
  }

  /**
   * A tool call of the visit as it starts (#848): its name only, never its arguments, under the step
   * of the model call that asked for it (#1311) — that call's `attempt`.
   */
  toolCall(tool: string, attempt: number): void {
    this.sink.tap?.toolCall({ ...this.site, attempt }, tool);
    this.sink.emit({ kind: StreamEventKind.ToolCall, tool, step: { ...this.site, attempt } });
  }

  /** The latest attempt is rejected (a judge). */
  discardLast(reason: StreamDiscardReason): void {
    this.#last?.discard(reason);
  }

  /** The visit ended in failure: what is still shown is retracted, what is held is dropped. */
  fail(): void {
    this.#last?.discard(StreamDiscardReason.Failed);
  }

  /** The visit's checks passed: a held answer goes out now, as `finalText` when the checks read one. */
  release(finalText?: string): void {
    this.#last?.release(finalText);
  }
}

/** The `configurable` key of the visit's stream: its loop's nodes read it, nothing else does. */
const AGENT_STREAM_KEY = "agentStream";

/** The config with the visit's stream: only the nodes of the agent's own loop hear it. */
export function withAgentStream(
  config: RunnableConfig | undefined,
  stream: AgentStream | undefined,
): RunnableConfig | undefined {
  if (stream === undefined) return config;
  return { ...config, configurable: { ...config?.configurable, [AGENT_STREAM_KEY]: stream } };
}

/** The visit's stream a loop node was given; `undefined` when nothing listens or outside a visit. */
export function agentStreamOf(config: RunnableConfig | undefined): AgentStream | undefined {
  const found: unknown = config?.configurable?.[AGENT_STREAM_KEY];
  return found instanceof AgentStream ? found : undefined;
}
