import { inTenantOf } from "../flow/context/tenant-scope.js";
import {
  warnLoggerFailed,
  type LineMask,
  type LogAttributes,
  type LogEntry,
  type LogLevel,
  type LogPlace,
  type Logger,
} from "../infrastructure/logger.js";
import {
  callSiteOf,
  framePlaceOf,
  identityOf,
  openFrame,
  type CallSiteParts,
} from "./call-site.js";
import type { CallSite } from "./call-site.js";
import {
  failedPayload,
  hiddenPayload,
  isMaskable,
  maskedLater,
  maskedNow,
  payloadOf,
  type LogPayload,
} from "./log-payload.js";
import { asLogLine } from "../app/component-scope.js";
import { DetectorWait, isFailedText } from "./detector-wait.js";
import { maskedLine } from "./line-mask.js";
import type { OtelLogSink } from "./otel-logs.js";
import { MASK_FAILED } from "./log-payload.js";

export { MASK_FAILED, attributeValueOf } from "./log-payload.js";

/**
 * The application's log pipeline (#1610): where a component's log entry — written through `StepLogger`
 * or through the `Logger` it injects — takes its place in the system (the step, the lease, the trace),
 * is masked by the workflow chain's `@PiiPolicy` policies, and is handed to the `Logger` and to the
 * OpenTelemetry `loggerProvider`, in the order it was written.
 *
 * The place is read at the call, before any waiting: an entry logged in a step says that step, however
 * late a project's own (asynchronous) detector answers. An entry is masked and written at once when the
 * policies in effect have no such detector and none before it is still waiting; otherwise it queues
 * behind them, so the order of the calls is the order of the lines.
 */

/** What the pipeline writes with: the instance's own parts, bound once they exist. */
export interface LogPipelineParts extends CallSiteParts {
  /** The instance's `Logger` itself: what it writes is final. */
  readonly logger: Logger;
  readonly otel?: OtelLogSink | undefined;
}

/** What a call is: the level, the stable code, the text and the structured attributes. */
export interface LogCall {
  readonly level: LogLevel;
  readonly code: string;
  readonly message: string;
  readonly attributes?: unknown;
  /**
   * Attributes the writer vouches for, written as they are and never shown to a mask (the control plane's audit, #1626: who
   * acted on what). Names and ids only: a text a person wrote belongs in `attributes`.
   */
  readonly own?: LogAttributes;
  /** When, as the writer said it (an entry of a `Logger`); else the application's clock at the call. */
  readonly time?: Date;
  /** The fields the writer already said (an entry of a `Logger`): they stand over the step's. */
  readonly given?: LogPlace;
}

/** The application's log pipeline. */
export class LogPipeline {
  #parts: LogPipelineParts | undefined;
  /** The end of the queue of entries waiting for an asynchronous detector; never rejects. */
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  /** Aborted when the stop's end passes: what still waits for a detector is written as `MASK_FAILED`. */
  readonly #closing = new AbortController();
  /** The waits for detectors: one that ran out of time is not asked again for a while. */
  readonly #waits = new DetectorWait(this.#closing.signal);

  /** The instance's parts: before them nothing is written (a container outside an application). */
  bind(parts: LogPipelineParts): void {
    this.#parts = parts;
  }

  /** Whether the pipeline writes: bound to an application instance. */
  get isBound(): boolean {
    return this.#parts !== undefined;
  }

  /**
   * Resolves when every entry logged before this call has been written: the queue as it is now, so entries
   * that keep arriving never keep it waiting.
   */
  async settled(): Promise<void> {
    await this.#tail;
  }

  /** `app.flushLogs()`: the entries written, then the provider's own queue sent. */
  async flush(): Promise<void> {
    await this.settled();
    await this.#parts?.otel?.flush();
  }

  /**
   * `app.close()`: written, then a caller's provider flushed (an adapter of the application's flushed and shut
   * down). When `deadline` aborts (the stop's end) the entries still waiting for a detector are written at once
   * as `MASK_FAILED`: the queue never holds the stop.
   */
  async close(deadline?: AbortSignal): Promise<void> {
    const closeAtDeadline = (): void => {
      this.#closing.abort();
    };
    if (deadline?.aborted === true) closeAtDeadline();
    else deadline?.addEventListener("abort", closeAtDeadline);
    try {
      await this.settled();
    } finally {
      deadline?.removeEventListener("abort", closeAtDeadline);
    }
    await this.#parts?.otel?.close();
  }

  /**
   * An entry the framework wrote: stamped with the instance, build and the step's place where it is written inside one. One
   * masked already is handed on at once; one with `masks`, whose policies have a detector that may wait, queues with the components'
   * entries and is written when they answered, `MASK_FAILED` past their bound (review 0.1.4) and, for a while after that, at once.
   */
  writeFramework(entry: LogEntry, masks: readonly LineMask[] = []): void {
    const parts = this.#parts;
    if (parts === undefined) return;
    const frame = openFrame();
    const place = framePlaceOf(frame);
    // an entry about another execution than the step's keeps nothing of the step's place or trace
    const isOther = entry.executionId !== undefined && entry.executionId !== place.executionId;
    const placed = { ...(isOther ? {} : place), ...identityOf(parts), ...entry };
    if (masks.length === 0) {
      this.#emit(parts, placed);
      return;
    }
    void this.#queue(async () => {
      const message = await maskedLine(entry.message, masks, this.#waits, parts.clock);
      return this.#emit(parts, { ...placed, message });
    });
  }

  /**
   * A log call of a component (`StepLogger`, or `write` on the `Logger` it injected): its place read now,
   * its text and attributes masked, written in the order of the calls.
   */
  log(call: LogCall): void {
    void this.#queued(call);
  }

  /**
   * `log`, for a writer that must know what became of its entry (the control plane's audit, #1626): `true` once the
   * `Logger` took it, `false` when it threw — which `log` only tells the process — or when the entry's mask failed: what was
   * written then does not say what the writer had to.
   */
  async taken(call: LogCall): Promise<boolean> {
    return this.#queued(call);
  }

  /** The entry written at once, or behind the ones that wait for a detector: whether it was taken; never rejects. */
  #queued(call: LogCall): boolean | Promise<boolean> {
    const parts = this.#parts;
    if (parts === undefined) return false;
    const site = callSiteOf(parts);
    const payload = inTenantOf(call.given, () =>
      hiddenPayload(payloadOf(call.message, call.attributes), site.hides),
    );
    if (this.#pending === 0 && isMaskable(site.mask)) {
      const { mask } = site;
      const masked = inTenantOf(call.given, () => maskedNow(mask, site.sensitive, payload));
      return this.#write(parts, site, call, masked);
    }
    return this.#queue(async () => {
      const shown = await this.#waits.answerOf(parts.clock, site.mask, {
        ask: () => inTenantOf(call.given, () => maskedLater(site.mask, site.sensitive, payload)),
        failed: failedPayload(payload),
        hasFailed: ({ message }) => isFailedText(message),
      });
      return this.#write(parts, site, call, shown);
    });
  }

  /** `write` after every entry that is waiting already: whether its entry was taken. */
  #queue(write: () => Promise<boolean>): Promise<boolean> {
    this.#pending += 1;
    const written = this.#tail.then(write).finally(() => {
      this.#pending -= 1;
    });
    this.#tail = written.then(() => undefined);
    return written;
  }

  #write(parts: LogPipelineParts, site: CallSite, call: LogCall, masked: LogPayload): boolean {
    // what the writer said stands over the step's place; an entry about another execution takes none of it
    const { given } = call;
    const isOther =
      given?.executionId !== undefined && given.executionId !== site.place.executionId;
    const attributes =
      call.own === undefined ? masked.attributes : { ...masked.attributes, ...call.own };
    const isWritten = this.#emit(parts, {
      level: call.level,
      code: call.code,
      message: masked.message,
      time: call.time ?? site.time,
      ...(isOther ? {} : site.place),
      ...identityOf(parts),
      ...given,
      ...(attributes === undefined ? {} : { attributes }),
    });
    return isWritten && masked.message !== MASK_FAILED;
  }

  /** Hands the entry to the `Logger` and the OpenTelemetry sink: whether the `Logger` took it. */
  #emit(parts: LogPipelineParts, entry: LogEntry): boolean {
    let isTaken = true;
    try {
      asLogLine(() => {
        parts.logger.write(entry);
      });
    } catch (error) {
      isTaken = false;
      warnLoggerFailed(parts.logger, entry.code, error);
    }
    parts.otel?.emit(entry);
    return isTaken;
  }
}
