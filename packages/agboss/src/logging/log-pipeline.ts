import {
  warnLoggerFailed,
  type LineMask,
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
  isMaskable,
  maskedLater,
  maskedNow,
  payloadOf,
  type LogPayload,
} from "./log-payload.js";
import { DEFAULT_PII_DETECTOR_TIMEOUT } from "../pii/pii-policy.decorator.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import type { Milliseconds } from "../units/index.js";
import { lineTimeoutOf, maskedLine } from "./line-mask.js";
import type { OtelLogSink } from "./otel-logs.js";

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
   * entries and is written when they answered, `MASK_FAILED` past their bound (review 0.1.4).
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
    this.#queue(async () => {
      const masked = maskedLine(entry.message, masks);
      const message = await this.#within(parts, lineTimeoutOf(masks), masked, MASK_FAILED);
      this.#emit(parts, { ...placed, message });
    });
  }

  /**
   * A log call of a component (`StepLogger`, or `write` on the `Logger` it injected): its place read now,
   * its text and attributes masked, written in the order of the calls.
   */
  log(call: LogCall): void {
    const parts = this.#parts;
    if (parts === undefined) return;
    const site = callSiteOf(parts);
    const payload = payloadOf(call.message, call.attributes);
    if (this.#pending === 0 && isMaskable(site.mask)) {
      this.#write(parts, site, call, maskedNow(site.mask, site.sensitive, payload));
      return;
    }
    this.#queue(async () => {
      const masked = maskedLater(site.mask, site.sensitive, payload);
      const timeout = site.mask.detectorTimeout ?? DEFAULT_PII_DETECTOR_TIMEOUT;
      const shown = await this.#within(parts, timeout, masked, failedPayload(payload));
      this.#write(parts, site, call, shown);
    });
  }

  /** `write` after every entry that is waiting already. */
  #queue(write: () => Promise<void>): void {
    this.#pending += 1;
    this.#tail = this.#tail.then(write).finally(() => {
      this.#pending -= 1;
    });
  }

  /**
   * What a detector that may wait answers, within its bound (the policies' `timeout`, five seconds by default) and
   * the stop's end: past either it is `failed`, never raw, and the queue goes on.
   */
  async #within<T>(
    parts: LogPipelineParts,
    timeout: Milliseconds,
    masked: Promise<T>,
    failed: T,
  ): Promise<T> {
    const own = new AbortController();
    const closing = this.#closing.signal;
    const closed = new Promise<T>((resolve) => {
      if (closing.aborted) resolve(failed);
      else
        closing.addEventListener(
          "abort",
          () => {
            resolve(failed);
          },
          { signal: own.signal },
        );
    });
    const late = parts.clock.sleep(timeout, own.signal).then(() => failed);
    try {
      return await Promise.race([masked, late, closed]);
    } finally {
      own.abort();
    }
  }

  #write(parts: LogPipelineParts, site: CallSite, call: LogCall, masked: LogPayload): void {
    // what the writer said stands over the step's place; an entry about another execution takes none of it
    const { given } = call;
    const isOther =
      given?.executionId !== undefined && given.executionId !== site.place.executionId;
    this.#emit(parts, {
      level: call.level,
      code: call.code,
      message: masked.message,
      time: call.time ?? site.time,
      ...(isOther ? {} : site.place),
      ...identityOf(parts),
      ...given,
      ...(masked.attributes === undefined ? {} : { attributes: masked.attributes }),
    });
  }

  #emit(parts: LogPipelineParts, entry: LogEntry): void {
    try {
      parts.logger.write(entry);
    } catch (error) {
      warnLoggerFailed(parts.logger, entry.code, error);
    }
    parts.otel?.emit(entry);
  }
}
