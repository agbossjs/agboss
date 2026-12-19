import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  ExecutionStreamRepository,
  ExecutionTimelineEvent,
} from "../infrastructure/execution-stream.repository.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import { StreamObservabilityMasker } from "../run/stream/stream-observability-masker.js";
import type { AttemptTap, StreamTap } from "../run/stream/stream-tap.js";
import type { StreamDiscardReason, StreamStep } from "../run/types.js";
import { StreamRetention } from "../application/retention.js";
import { ms, type Milliseconds } from "../units/index.js";
import { StreamRecorder, type RecordedEvent } from "./stream-recorder.js";

/**
 * The execution stream of an application that records it (#1613): one recorder per tree on this instance, shared by
 * what taps the run's text (`StreamTap`) and by the observer that tells the timeline's other events. Every instance that
 * runs a part of a tree has a recorder of its own for it; the store gives the sequences, so they merge in order of the writes.
 */
export interface StreamRecordingParts {
  readonly streams: ExecutionStreamRepository;
  readonly clock: Clock;
  readonly log?: FrameworkLog | undefined;
  /** `retention.executionStream`: how long an ended tree's stream stays, or `StreamRetention.WhenTreeEnds`. */
  readonly retention: Milliseconds | StreamRetention;
  readonly maxEventsPerTree: number;
  /**
   * Whose tree it is, for the erasure by thread and by owner: its thread (when the first event did not name it, as a lease
   * takeover does not) and the thread's owner, none for a thread without one. `workflow` is the one the first event named.
   */
  readonly identityOf: (
    tree: RecordedTree,
  ) => Promise<{ readonly threadId?: string | undefined; readonly ownerId?: string | undefined }>;
}

/** The tree a recorder writes: where it is, and whose thread. */
export interface RecordedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
  /** The root's workflow: what the thread's owner is read by. */
  readonly workflow: string;
}

/** How often the identity of a tree is asked for before the events of it are given up on (they are asked again with the next event). */
const IDENTITY_TRIES = 3;

/** Of the events waiting for a recorder, how many are kept: more are dropped, not held for ever. */
export const BUFFER_LIMIT = 2000;

export class StreamRecording {
  readonly #recorders = new Map<string, Promise<StreamRecorder>>();
  readonly #isReported = new Set<string>();

  constructor(private readonly parts: StreamRecordingParts) {}

  get clock(): Clock {
    return this.parts.clock;
  }

  /**
   * The recorder of a tree on this instance, made on the first event — once the tree's thread and owner are known: a row
   * written without them is one an erasure of the owner or of the thread could not find. When they cannot be read the
   * events are not written (the recorder is asked for again with the next one), and it is told once per tree (`stream.persist-failed`).
   */
  recorderOf(tree: RecordedTree): Promise<StreamRecorder> {
    const key = `${tree.tenantId}\u0000${tree.rootExecutionId}`;
    const found = this.#recorders.get(key);
    if (found !== undefined) return found;
    const made = this.#made(tree).catch((error: unknown) => {
      this.#recorders.delete(key);
      this.#report(key, tree, error);
      throw error;
    });
    this.#recorders.set(key, made);
    return made;
  }

  async #identityOf(
    tree: RecordedTree,
  ): Promise<{ readonly threadId: string; readonly ownerId: string | undefined }> {
    let failure: unknown;
    for (let attempt = 0; attempt < IDENTITY_TRIES; attempt += 1) {
      try {
        const known = await this.parts.identityOf(tree);
        const threadId = tree.threadId === "" ? known.threadId : tree.threadId;
        if (threadId === undefined || threadId === "")
          throw new Error("the thread of the tree is not known");
        return { threadId, ownerId: known.ownerId };
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  async #made(tree: RecordedTree): Promise<StreamRecorder> {
    const { tenantId, rootExecutionId } = tree;
    const { threadId, ownerId } = await this.#identityOf(tree);
    const { retention } = this.parts;
    return new StreamRecorder({
      streams: this.parts.streams,
      clock: this.parts.clock,
      tree: { tenantId, rootExecutionId, threadId, ownerId },
      maxEventsPerTree: this.parts.maxEventsPerTree,
      retention: retention === StreamRetention.WhenTreeEnds ? ms(0) : retention,
      log: this.parts.log,
    });
  }

  #report(key: string, tree: RecordedTree, error: unknown): void {
    if (this.#isReported.has(key)) return;
    this.#isReported.add(key);
    const kind = error instanceof Error ? error.name : typeof error;
    this.parts.log?.warn(
      "stream.persist-failed",
      `the execution stream of a tree could not be written (${kind}: the tree's thread and owner are not known): its events are not recorded until they are - said once per tree`,
      { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
    );
  }

  /** The tree's events written and the recorder let go: a paused or ended tree keeps no recorder in memory. */
  async closed(tree: RecordedTree): Promise<void> {
    const key = `${tree.tenantId}\u0000${tree.rootExecutionId}`;
    const recorder = await this.#recorders.get(key)?.catch(() => undefined);
    this.#recorders.delete(key);
    await recorder?.flush();
  }

  /** What a run of `tree`'s root hands its streamed text to. */
  tapOf(tree: RecordedTree, mask: ObservabilityMask): StreamTap {
    return new RecordingTap(this, tree, mask);
  }
}

/** The ids of a step of the visit's execution: its branch, without the item of a per-item launch. */
const executionOf = (step: StreamStep): string => step.branch.split(":")[0] ?? step.branch;

/** The text and the tool calls of one run, in order: what waits for the masker waits behind the text before it. */
class RecordingTap implements StreamTap {
  #recorder: StreamRecorder | undefined;
  #buffered: RecordedEvent[] = [];
  #busy: Promise<void> = Promise.resolve();

  #isConnecting = false;

  constructor(
    private readonly recording: StreamRecording,
    private readonly tree: RecordedTree,
    private readonly mask: ObservabilityMask,
  ) {
    this.#connect();
  }

  /** Asks for the tree's recorder; one that could not be made is asked for again at the next event. */
  #connect(): void {
    if (this.#isConnecting || this.#recorder !== undefined) return;
    this.#isConnecting = true;
    void this.recording
      .recorderOf(this.tree)
      .then(
        (recorder) => {
          this.#recorder = recorder;
          for (const event of this.#buffered.splice(0)) recorder.record(event);
        },
        () => undefined,
      )
      .finally(() => {
        this.#isConnecting = false;
      });
  }

  /** The event is the recorder's now, or once it is made: a run never waits for a store. */
  emit(event: ExecutionTimelineEvent, step: StreamStep): void {
    const recorded: RecordedEvent = {
      at: this.recording.clock.now().toISOString(),
      tenantId: this.tree.tenantId,
      rootExecutionId: this.tree.rootExecutionId,
      executionId: executionOf(step),
      workflow: this.tree.workflow,
      event,
    };
    if (this.#recorder !== undefined) {
      this.#recorder.record(recorded);
      return;
    }
    // the tree's identity is not known yet: the events wait for it, a few of them — never written without it
    if (this.#buffered.length < BUFFER_LIMIT) this.#buffered.push(recorded);
    this.#connect();
  }

  /** `work` once the text still being masked is out; a failure is never the run's. */
  later(work: () => Promise<void> | void): void {
    this.#busy = this.#busy.then(work).catch(() => undefined);
  }

  attempt(step: StreamStep, isHeld: boolean): AttemptTap {
    return new AttemptRecording(this, step, isHeld, this.mask);
  }

  toolCall(step: StreamStep, tool: string): void {
    this.later(() => {
      this.emit({ kind: "tool-call", step, tool }, step);
    });
  }
}

/** One model call's text: masked as it is said, recorded as deltas; a retraction recorded when text was. */
class AttemptRecording implements AttemptTap {
  #emitted = false;
  readonly #masker: StreamObservabilityMasker;

  constructor(
    private readonly tap: RecordingTap,
    private readonly step: StreamStep,
    isHeld: boolean,
    mask: ObservabilityMask,
  ) {
    this.#masker = new StreamObservabilityMasker(
      mask,
      (delta) => {
        this.#emitted = true;
        tap.emit({ kind: "text-delta", step, delta }, step);
      },
      isHeld,
    );
  }

  push(token: string): void {
    this.#masker.push(token);
  }

  end(): void {
    // what settles at once is out now, in order; only a project's detector still being asked is waited for
    const ended = this.#masker.end();
    this.tap.later(async () => ended);
  }

  discard(reason: StreamDiscardReason): void {
    this.#masker.discard();
    this.tap.later(() => {
      if (this.#emitted) this.tap.emit({ kind: "discarded", step: this.step, reason }, this.step);
    });
  }

  release(finalText: string | undefined): void {
    const released = finalText === undefined ? undefined : this.#masker.release(finalText);
    this.tap.later(async () => released);
  }
}
