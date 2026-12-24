import { BaseCallbackHandler } from "../langchain-adapter/runnables.js";
import { inTenant } from "../flow/context/tenant-scope.js";
import { context, SpanKind, trace, type SpanContext, type Tracer } from "@opentelemetry/api";
import type { AppTrace, OpenSpan } from "./app-trace.js";
import {
  chainOf,
  maskedAttributes,
  modelOf,
  serializedName,
  startTexts,
  usageOf,
} from "./span-values.js";
import { endSpan, settleSpan, type RunEnd } from "./span-end.js";
import { knownIn } from "./span-known.js";
import type { TraceOrigin } from "./trace-origin.js";
import { linksOptionOf, onceOf, startContextOf } from "./otel-origin.js";
import type { TraceContext } from "./types.js";

/**
 * The framework's own OpenTelemetry emitter (#1324f): a LangChain callback handler that turns each
 * chain, model call, tool call and retrieval of a run into a span on the caller's provider.
 *
 * **Every value a run produced is masked before it is set on a span.** A span starts carrying only
 * what the code itself names (its operation, its workflow's name and chain); each of its inputs,
 * outputs, metadata, session and error texts goes through the PII policies of every workflow of its
 * chain (#1150) and only then through `setAttributes` / `addEvent` / `setStatus` (`span-values.ts`).
 * A processor or exporter of the provider — one that is not ours — never sees an unmasked value, so
 * nothing here relies on mutating a finished span. A mask that throws leaves `MASK_FAILED`.
 */

export const OPERATION = "agboss.operation";
/** The workflow the span's step belongs to (a child's own, not its root's). */
export const WORKFLOW_ATTRIBUTE = "agboss.workflow.name";
/** The workflows its masks come from: the root's name, every ancestor's and its own, as a JSON array (#1150). */
export const WORKFLOW_CHAIN_ATTRIBUTE = "agboss.workflow.chain";

type Metadata = Record<string, unknown> | undefined;

/** What a run start gives the emitter. */
interface RunStart {
  readonly runId: string;
  readonly parentRunId: string | undefined;
  readonly operation: "chain" | "llm" | "tool" | "retriever";
  readonly name: string;
  readonly input: unknown;
  readonly metadata: Metadata;
  readonly tags: readonly string[] | undefined;
  readonly model?: string | undefined;
}

export class OtelCallbackHandler extends BaseCallbackHandler {
  name = "agboss-otel";
  /** The pass's origin, given once: to its first span with no parent (the root). */
  private readonly takeOrigin: () => TraceOrigin | undefined;

  constructor(
    private readonly app: AppTrace,
    private readonly tracer: Tracer,
    private readonly run: TraceContext,
  ) {
    super();
    this.takeOrigin = onceOf(run.origin);
  }

  /**
   * Starts the span now (its time and parent are the run's); a tracing failure is never the run's. As work on the run's tenant:
   * LangChain calls this handler from a queue all runs share, in the async context of whichever of them started the queue.
   */
  private begin(start: RunStart): void {
    try {
      inTenant(this.run.tenantId, () => {
        this.start(start);
      });
    } catch {
      // never thrown into the run
    }
  }

  /** The span context of a run in flight; `undefined` when it has none (it ended, or never started). */
  spanContextOf(runId: string | undefined): SpanContext | undefined {
    return this.app.open.get(runId ?? "")?.span.spanContext();
  }

  private start(start: RunStart): void {
    const around = this.app.open.get(start.parentRunId ?? "");
    const parent = around?.span;
    const origin = parent === undefined ? this.takeOrigin() : undefined;
    const { workflow, chain } = chainOf(start.metadata);
    const masks = this.app.masksOf(chain, this.run.contexts);
    const span = this.tracer.startSpan(
      start.name,
      {
        kind: SpanKind.INTERNAL,
        ...linksOptionOf(origin),
        attributes: {
          [OPERATION]: start.operation,
          [WORKFLOW_ATTRIBUTE]: workflow ?? this.run.bundle,
          ...(chain === undefined ? {} : { [WORKFLOW_CHAIN_ATTRIBUTE]: JSON.stringify(chain) }),
        },
      },
      parent === undefined ? startContextOf(origin) : trace.setSpan(context.active(), parent),
    );
    const known = knownIn(around, masks, start.input);
    const open: OpenSpan = { span, ready: Promise.resolve(), masks, known };
    this.app.open.set(start.runId, open);
    this.app.live.set(span.spanContext().spanId, open);
    const texts = startTexts(start, parent === undefined ? this.run : undefined);
    settleSpan(this.app, open, async () => {
      span.setAttributes(await maskedAttributes(texts, masks, known));
    });
  }

  /** Ends the span once everything before it is set; `end` is masked like everything else. */
  private finish(runId: string, end: RunEnd): void {
    const open = this.app.open.get(runId);
    if (open === undefined) return;
    this.app.open.delete(runId);
    inTenant(this.run.tenantId, () => {
      endSpan(this.app, open, end);
    });
  }

  // LangChain calls these as (…, runId, parentRunId, tags, metadata, …): its typings list them in
  // another order for chains, so the starts are written out against what the callback manager does.
  override handleChainStart(
    chain: unknown,
    inputs: unknown,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    _runType?: string,
    runName?: string,
  ): void {
    const name = runName ?? serializedName(chain);
    this.begin({ runId, parentRunId, operation: "chain", name, input: inputs, metadata, tags });
  }

  override handleLLMStart(
    llm: unknown,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    extra?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
  ): void {
    const name = runName ?? serializedName(llm);
    const model = modelOf(extra, metadata);
    this.begin({
      runId,
      parentRunId,
      operation: "llm",
      name,
      input: prompts,
      metadata,
      tags,
      model,
    });
  }

  override handleChatModelStart(
    llm: unknown,
    messages: unknown[][],
    runId: string,
    parentRunId?: string,
    extra?: Record<string, unknown>,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
  ): void {
    const name = runName ?? serializedName(llm);
    const model = modelOf(extra, metadata);
    this.begin({
      runId,
      parentRunId,
      operation: "llm",
      name,
      input: messages,
      metadata,
      tags,
      model,
    });
  }

  override handleToolStart(
    tool: unknown,
    input: string,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
  ): void {
    const name = runName ?? serializedName(tool);
    this.begin({ runId, parentRunId, operation: "tool", name, input, metadata, tags });
  }

  override handleRetrieverStart(
    retriever: unknown,
    query: string,
    runId: string,
    parentRunId?: string,
    tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
  ): void {
    const name = runName ?? serializedName(retriever);
    this.begin({ runId, parentRunId, operation: "retriever", name, input: query, metadata, tags });
  }

  override handleChainEnd(outputs: unknown, runId: string): void {
    this.finish(runId, { output: outputs });
  }

  override handleLLMEnd(output: unknown, runId: string): void {
    const generations = (output as { generations?: unknown } | null)?.generations;
    this.finish(runId, { output: generations ?? output, numbers: usageOf(output) });
  }

  override handleToolEnd(output: unknown, runId: string): void {
    this.finish(runId, { output });
  }

  override handleRetrieverEnd(documents: unknown, runId: string): void {
    this.finish(runId, { output: documents });
  }

  override handleChainError(error: unknown, runId: string): void {
    this.finish(runId, { error });
  }

  override handleLLMError(error: unknown, runId: string): void {
    this.finish(runId, { error });
  }

  override handleToolError(error: unknown, runId: string): void {
    this.finish(runId, { error });
  }

  override handleRetrieverError(error: unknown, runId: string): void {
    this.finish(runId, { error });
  }
}
