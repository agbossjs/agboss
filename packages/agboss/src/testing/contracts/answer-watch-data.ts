import { expect } from "vitest";
import type { ChildExecutionQueueWatch } from "../../infrastructure/child-queue-results.js";
import type {
  PauseRecord,
  PausedExecutionRepository,
} from "../../infrastructure/paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import type { AnsweredRoot } from "../../infrastructure/root-wakes.js";
import { APPROVED_BY_MANAGER, BEFORE_DEADLINE, expiringPauseOf } from "./paused-execution-data.js";

/** What the cases of `watchAnswered` share (#1614): a child's pause, an answer for the workers, a watch and what it was told. */
type Store = PausedExecutionRepository;

export const DEFAULT = "default";
export const OTHER_TENANT = "acme";
/** The tree of the answer recorded last, whose signal closes a case. */
export const LAST = "run-last";

/** An open watch and what it was told. */
export interface Listener {
  readonly told: AnsweredRoot[];
  readonly watch: ChildExecutionQueueWatch;
  /** Resolves once the tree was told of. */
  readonly until: (rootExecutionId: string) => Promise<void>;
}

export async function listenerOn(store: Store, onTold?: () => void): Promise<Listener> {
  if (store.watchAnswered === undefined) throw new Error("the store has no watchAnswered");
  const told: AnsweredRoot[] = [];
  const waiting = new Map<string, () => void>();
  const watch = await store.watchAnswered((root) => {
    told.push(root);
    onTold?.();
    waiting.get(root.rootExecutionId)?.();
  });
  const isTold = (id: string): boolean => told.some((root) => root.rootExecutionId === id);
  const until = (id: string): Promise<void> =>
    new Promise((resolve) => {
      if (isTold(id)) resolve();
      else waiting.set(id, resolve);
    });
  return { told, watch, until };
}

/**
 * A pause of the tree, due at `DEADLINE`: a child workflow's, as every pause here, so its `executionId` is never the tree's. A
 * worker told of the child's id finds no root and leaves the answer to the sweep.
 */
export const opened = (
  store: Store,
  pauseId: string,
  rootExecutionId: string,
  tenantId: string = DEFAULT,
): Promise<PauseRecord> =>
  store.findOrCreateByStepKey({
    ...expiringPauseOf(pauseId, `${rootExecutionId}:clerk-agent:1:call-1`),
    tenantId,
    rootExecutionId,
    executionId: `${rootExecutionId}-child`,
  });

/** An answer recorded for the workers. */
export const answered = (
  store: Store,
  pauseId: string,
  at: Date = BEFORE_DEADLINE,
  tenantId: string = DEFAULT,
): Promise<PauseRecord | undefined> =>
  store.resolveByTenantIdAndPauseId(
    tenantId,
    pauseId,
    APPROVED_BY_MANAGER,
    at,
    NO_RECIPIENTS,
    undefined,
    true,
  );

/** Records the last answer and waits for its signal: every earlier one has arrived by then. */
export async function lastTold(store: Store, listener: Listener): Promise<void> {
  await opened(store, "pause-last", LAST);
  expect(await answered(store, "pause-last")).toBeDefined();
  await listener.until(LAST);
}

export const LAST_ROOT: AnsweredRoot = { tenantId: DEFAULT, rootExecutionId: LAST };
