import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type {
  ExecutionStreamRepository,
  ExecutionStreamSlice,
  ExecutionStreamView,
  SequencedExecutionEvent,
} from "../infrastructure/execution-stream.repository.js";
import { ms } from "../units/index.js";
import { viewedEventOf } from "./execution-stream-view.js";

/**
 * `app.watchExecution` (#1613): a tree's stream read from any `afterSequence` cursor, on any instance, as an async iterable that
 * ends when the tree's stream does. The store is read on the application's `Clock` (a poll every `WATCH_POLL`, or at
 * once when the store's `watchTree` says the tree moved), so a test moves it with `clock.advance`.
 */

/** How often a reader looks at the store when nothing woke it: the floor of the stream's latency. */
export const WATCH_POLL = ms(250);

/** How many events one read of the store takes. */
export const WATCH_PAGE = 200;

/** What the watcher knows of an execution from outside the stream: that it exists, and whose thread it is. */
export interface WatchedIdentity {
  /** The thread's owner; none for a thread without one. */
  readonly ownerId?: string | undefined;
}

/** What `watchExecutionOf` reads. */
export interface WatchParts {
  readonly streams: ExecutionStreamRepository;
  readonly clock: Clock;
  /** The tree's identity from the execution records; `undefined` when the tenant has no such execution (yet). */
  readonly identityOf: (tree: ExecutionTree) => Promise<WatchedIdentity | undefined>;
}

/** One watch: where it reads, from where, for whom. */
export interface WatchRequest {
  readonly tree: ExecutionTree;
  readonly ownerId?: string | undefined;
  readonly afterSequence: number;
  readonly view: ExecutionStreamView;
  readonly isFollowing: boolean;
  readonly signal?: AbortSignal | undefined;
}

const notTheOwner = (tree: ExecutionTree): ExecutionError.ThreadOwnerMismatch =>
  new ExecutionError.ThreadOwnerMismatch({
    message: `Execution ${tree.rootExecutionId} belongs to another owner`,
    details: { execution: tree.rootExecutionId },
  });

const unknown = (tree: ExecutionTree): ExecutionError.UnknownExecution =>
  new ExecutionError.UnknownExecution({
    message: `Execution ${tree.rootExecutionId} is unknown to tenant ${tree.tenantId}`,
    details: { execution: tree.rootExecutionId },
  });

/** The synthetic event that tells a reader its cursor is older than the ring buffer: what it missed may hold a retraction. */
function expiredAt(
  request: WatchRequest,
  slice: ExecutionStreamSlice,
  at: Date,
): SequencedExecutionEvent {
  const [first] = slice.events;
  if (first === undefined) throw new Error("a stream whose cursor expired has an event after it");
  return {
    sequence: slice.firstAvailableSequence - 1,
    at: at.toISOString(),
    tenantId: request.tree.tenantId,
    rootExecutionId: request.tree.rootExecutionId,
    executionId: request.tree.rootExecutionId,
    workflow: first.workflow,
    event: {
      kind: "cursor-expired",
      requestedAfterSequence: request.afterSequence,
      firstAvailableSequence: slice.firstAvailableSequence,
    },
  };
}

/** A wake-up that never comes: what a wait that has just been woken for nothing listens to besides the poll. */
const NO_WAKE: Promise<void> = new Promise<void>(() => undefined);

/**
 * A wait of the poll's length that ends at once when the tree moves, the reader aborts, or it is closed; whether the
 * store's wake-up (not the poll, an abort or a close) ended it.
 */
async function waited(
  parts: WatchParts,
  request: WatchRequest,
  moved: Promise<void>,
): Promise<boolean> {
  // an abort that came before the wait has no event left to wake it
  if (request.signal?.aborted === true) {
    // Stryker disable next-line BooleanLiteral: equivalent: the outer while exits immediately on request.signal?.aborted before reading #isWoken
    return false;
  }
  const stop = new AbortController();
  const abort = (): void => {
    stop.abort();
  };
  request.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([
      // Stryker disable next-line ArrowFunction: equivalent: #isWoken is only read as a truth value in heardAfter, so undefined acts as false
      parts.clock.sleep(WATCH_POLL, stop.signal).then(() => false),
      moved.then(() => true),
    ]);
  } finally {
    request.signal?.removeEventListener("abort", abort);
    stop.abort();
  }
}

/**
 * The waits of one watch. A wake-up that brought no move (the last sequence is what the read before it saw) is not heard
 * again before the poll: a store that wakes at once and for ever, or a promise that is told already, makes the watch read
 * at the poll's pace, never in a loop of microtasks.
 */
class WakeGate {
  #seen: number | undefined;
  #isWoken = false;

  constructor(
    private readonly parts: WatchParts,
    private readonly request: WatchRequest,
  ) {}

  /** The wake-up the next wait listens to, given what the read after the last wait saw. */
  heardAfter(slice: ExecutionStreamSlice | undefined, moved: Promise<void>): Promise<void> {
    const isEmpty = this.#isWoken && slice?.lastSequence === this.#seen;
    // Stryker disable next-line BooleanLiteral: equivalent: wait() always overwrites #isWoken before the next heardAfter() call
    this.#isWoken = false;
    this.#seen = slice?.lastSequence;
    return isEmpty ? NO_WAKE : moved;
  }

  async wait(heard: Promise<void>): Promise<void> {
    this.#isWoken = await waited(this.parts, this.request, heard);
  }
}

/**
 * The tree's moves as promises: `next()` is the promise of the next wake-up of the store's `watchTree`, taken before the
 * store is read, so a move that comes while it is read is not lost; a store with no `watchTree` never wakes it.
 */
async function wakeUpsOf(
  parts: WatchParts,
  tree: ExecutionTree,
): Promise<{ next(): Promise<void>; close(): Promise<void> }> {
  let wake = (): void => undefined;
  let moved = Promise.resolve();
  const arm = (): void => {
    moved = new Promise<void>((resolve) => {
      wake = () => {
        // this promise is told, and the next wake-up has its own
        resolve();
        arm();
      };
    });
  };
  arm();
  const watch = await parts.streams.watchTree?.(tree, () => {
    wake();
  });
  return {
    // a store with no `watchTree` never calls `wake`: its promise stays pending and the poll is the floor
    next: () => moved,
    close: async () => watch?.close(),
  };
}

/** Who the watch is for, checked: a `"client"` view is the thread owner's, of an execution the records know. */
async function accessChecked(
  parts: WatchParts,
  request: WatchRequest,
): Promise<WatchedIdentity | undefined> {
  const identity = await parts.identityOf(request.tree);
  if (request.view !== "client") return identity;
  if (identity === undefined) throw unknown(request.tree);
  if (identity.ownerId !== undefined && identity.ownerId !== request.ownerId)
    throw notTheOwner(request.tree);
  return identity;
}

/** The execution the records know now, or `UnknownExecution`: a root with no stream yet may still be waiting for its worker. */
async function stillKnown(
  parts: WatchParts,
  tree: ExecutionTree,
  identity: WatchedIdentity | undefined,
): Promise<WatchedIdentity> {
  const found = identity ?? (await parts.identityOf(tree));
  if (found === undefined) throw unknown(tree);
  return found;
}

/** The events of a page the view shows, and the cursor after it: a cursor the ring buffer passed starts where it does. */
function pageOf(
  slice: ExecutionStreamSlice,
  cursor: number,
  view: ExecutionStreamView,
): { readonly shown: SequencedExecutionEvent[]; readonly cursor: number } {
  const shown = slice.events.flatMap((event) => viewedEventOf(event, view) ?? []);
  const last = slice.events.at(-1)?.sequence ?? cursor;
  return { shown, cursor: Math.max(last, slice.firstAvailableSequence - 1) };
}

/** Whether a cursor is older than the buffer, so that what it missed may hold a retraction (`0` is the start, never expired). */
const isExpired = (cursor: number, slice: ExecutionStreamSlice): boolean =>
  cursor > 0 && cursor < slice.firstAvailableSequence - 1;

/** Whether the watch ends with this page: its tree ended, or it only drains and has. */
const isOver = (slice: ExecutionStreamSlice, cursor: number, request: WatchRequest): boolean =>
  cursor >= slice.lastSequence && (slice.isTerminal || !request.isFollowing);

/** The events of a tree after a cursor, as the view shows them; ends with the tree's stream, or when drained and not following. */
export async function* watchedExecution(
  parts: WatchParts,
  request: WatchRequest,
): AsyncGenerator<SequencedExecutionEvent> {
  const { tree, view } = request;
  let identity = await accessChecked(parts, request);
  const wakeUps = await wakeUpsOf(parts, tree);
  let cursor = request.afterSequence;
  const gate = new WakeGate(parts, request);
  try {
    while (request.signal?.aborted !== true) {
      const moved = wakeUps.next();
      const slice = await parts.streams.readAfter(tree, cursor, WATCH_PAGE);
      const heard = gate.heardAfter(slice, moved);
      if (slice === undefined) {
        identity = await stillKnown(parts, tree, identity);
        if (!request.isFollowing) return;
        await gate.wait(heard);
        continue;
      }
      if (isExpired(cursor, slice)) yield expiredAt(request, slice, parts.clock.now());
      const page = pageOf(slice, cursor, view);
      yield* page.shown;
      cursor = page.cursor;
      if (isOver(slice, cursor, request)) return;
      if (cursor >= slice.lastSequence) await gate.wait(heard);
    }
  } finally {
    await wakeUps.close();
  }
}
