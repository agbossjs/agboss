import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ExecutionStreamRepository,
  ExecutionStreamTreeKey,
  ExecutionTimelineEvent,
  SequencedExecutionEvent,
} from "../infrastructure/execution-stream.repository.js";
import { ms, type Milliseconds } from "../units/index.js";

/** The tree a recorder writes: where it is, and whose thread. */
export interface RecordedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
  /** The root's workflow: what the thread's owner is read by. */
  readonly workflow: string;
}

/** What the recorders of an instance are kept by: one per tree. */
export const keyOf = (tree: RecordedTree): string =>
  `${tree.tenantId}\u0000${tree.rootExecutionId}`;

/**
 * What writes a tree's events to its stream (#1613): the events of one run in the order they happened, written in batches.
 * Text deltas of one step that follow each other within `COALESCE_WINDOW` are one event (up to `COALESCE_BYTES`), so a model
 * that says a token a millisecond is not a row a token; any other event writes at once, after the text before it, and the
 * root's end closes the stream. Writes are one at a time, in order. A store that fails never fails the run: a warning, said
 * once per run (`stream.persist-failed`, as `stream.listener-failed` of #1008); an erased tree is not a failure — what
 * follows is dropped, nothing is written to it.
 */

/** How long a text delta waits for the one after it. */
export const COALESCE_WINDOW: Milliseconds = ms(40);

/** The most text one coalesced delta holds, in UTF-8 bytes. */
export const COALESCE_BYTES = 4096;

/** An event as the recorder is given it: the store gives the sequence. */
export type RecordedEvent = Omit<SequencedExecutionEvent, "sequence">;

/** What a recorder writes with. */
export interface StreamRecorderParts {
  readonly streams: ExecutionStreamRepository;
  readonly clock: Clock;
  readonly tree: ExecutionStreamTreeKey;
  /** The ring buffer's cap and how long an ended tree's stream is kept. */
  readonly maxEventsPerTree: number;
  readonly retention: Milliseconds;
  readonly log?: FrameworkLog | undefined;
}

type TextDelta = Omit<RecordedEvent, "event"> & {
  readonly event: Extract<ExecutionTimelineEvent, { readonly kind: "text-delta" }>;
};

const isText = (event: RecordedEvent): event is TextDelta => event.event.kind === "text-delta";

const sameStep = (left: TextDelta, right: TextDelta): boolean =>
  left.executionId === right.executionId &&
  JSON.stringify(left.event.step) === JSON.stringify(right.event.step);

export class StreamRecorder {
  #batch: RecordedEvent[] = [];
  #open: TextDelta | undefined;
  #timer: AbortController | undefined;
  #chain: Promise<void> = Promise.resolve();
  #isErased = false;
  #isReported = false;

  constructor(private readonly parts: StreamRecorderParts) {}

  /** One event of the run, as it happens. Never throws; the write is behind it. */
  record(event: RecordedEvent): void {
    if (this.#isErased) return;
    if (isText(event)) {
      this.#text(event);
      return;
    }
    this.#close();
    this.#batch.push(event);
    void this.flush();
  }

  /** Writes what is held now; resolves when everything recorded so far is written (or given up on). */
  flush(): Promise<void> {
    this.#timer?.abort();
    this.#timer = undefined;
    this.#close();
    const batch = this.#batch.splice(0);
    if (batch.length > 0) this.#chain = this.#chain.then(async () => this.#write(batch));
    return this.#chain;
  }

  #text(event: TextDelta): void {
    const open = this.#open;
    if (open !== undefined && sameStep(open, event) && this.#fits(open, event)) {
      this.#open = {
        ...open,
        event: { ...open.event, delta: open.event.delta + event.event.delta },
      };
      return;
    }
    this.#close();
    this.#open = event;
    this.#arm();
  }

  #fits(open: TextDelta, next: TextDelta): boolean {
    const bytes = Buffer.byteLength(open.event.delta) + Buffer.byteLength(next.event.delta);
    return bytes <= COALESCE_BYTES;
  }

  /** The coalesced delta is an event of the batch now. */
  #close(): void {
    if (this.#open === undefined) return;
    this.#batch.push(this.#open);
    this.#open = undefined;
  }

  /** The first delta of a window starts its clock: when it passes, what is held is written. */
  #arm(): void {
    if (this.#timer !== undefined) return;
    const timer = new AbortController();
    this.#timer = timer;
    void this.parts.clock.sleep(COALESCE_WINDOW, timer.signal).then(() => {
      if (timer.signal.aborted) return;
      this.#timer = undefined;
      void this.flush();
    });
  }

  async #write(batch: readonly RecordedEvent[]): Promise<void> {
    const { streams, tree, clock } = this.parts;
    const isTerminal = batch.some(
      ({ event, executionId }) =>
        event.kind === "execution-ended" && executionId === tree.rootExecutionId,
    );
    try {
      await streams.appendBatch(tree, batch, {
        maxEventsPerTree: this.parts.maxEventsPerTree,
        isTerminal,
        ...(isTerminal
          ? { expiresAt: new Date(clock.now().getTime() + this.parts.retention) }
          : {}),
      });
    } catch (error) {
      if (error instanceof ExecutionError.Erased) {
        this.#isErased = true;
        return;
      }
      this.#report(error);
    }
  }

  #report(error: unknown): void {
    if (this.#isReported) return;
    this.#isReported = true;
    const kind = error instanceof Error ? error.name : typeof error;
    this.parts.log?.warn(
      "stream.persist-failed",
      `the execution stream could not be written (${kind}); the run goes on and its stream has a gap - said once per run`,
      { executionId: this.parts.tree.rootExecutionId, tenantId: this.parts.tree.tenantId },
    );
  }
}
