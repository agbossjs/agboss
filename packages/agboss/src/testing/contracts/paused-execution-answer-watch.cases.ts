import { expect } from "vitest";
import {
  PauseResolution,
  PauseStatus,
  type PauseRecord,
  type PausedExecutionRepository,
} from "../../infrastructure/paused-execution.repository.js";
import { NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import {
  answered,
  DEFAULT,
  LAST_ROOT,
  lastTold,
  listenerOn,
  opened,
  OTHER_TENANT,
} from "./answer-watch-data.js";
import type { CapabilityCheck, ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  AFTER_DEADLINE,
  APPROVED_BY_MANAGER,
  BEFORE_DEADLINE,
  DEADLINE,
  decideNow,
  seenNow,
} from "./paused-execution-data.js";
import { claim, minute, polled } from "./paused-execution-poll-data.js";
import { StoreCapability } from "./store-capability.js";

type Store = PausedExecutionRepository;
type Instances = ContractInstances<Store>;

/**
 * `watchAnswered` (#1614, optional): an answer recorded for the workers tells every instance which tree has it, once, only if it was
 * recorded, and with the two ids alone. What must not be told is proved without waiting: one more answer is recorded after it, and
 * the store's signals keep their order, so all that came before that one is known when it arrives.
 */
const WATCH: CapabilityCheck<Store> = {
  capability: StoreCapability.WatchAnswered,
  isPresent: (store) => store.watchAnswered !== undefined,
  without: "an answer recorded on another instance waits for the sweep (#1614)",
};

const TOLD_CASES: readonly ContractCase<Store>[] = [
  {
    name: "an answer recorded on another instance tells the tree's two ids and nothing else, once (#1614)",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first, "pause-a", "run-1");
      const listener = await listenerOn(second);
      try {
        expect(await answered(first, "pause-a")).toMatchObject({ status: PauseStatus.Resolved });
        await listener.until("run-1");
        await lastTold(first, listener);
        // strictly these keys: a pause's id is the right to answer it
        expect(listener.told).toStrictEqual([
          { tenantId: DEFAULT, rootExecutionId: "run-1" },
          LAST_ROOT,
        ]);
      } finally {
        await listener.watch.close();
      }
    },
  },
  {
    name: "an answer is told with its own tenant, whose tree may have the id of another tenant's (#1614)",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first, "pause-a", "run-1");
      await opened(first, "pause-b", "run-1", OTHER_TENANT);
      const listener = await listenerOn(second);
      try {
        expect(await answered(first, "pause-b", BEFORE_DEADLINE, OTHER_TENANT)).toBeDefined();
        await lastTold(first, listener);
        expect(listener.told).toStrictEqual([
          { tenantId: OTHER_TENANT, rootExecutionId: "run-1" },
          LAST_ROOT,
        ]);
      } finally {
        await listener.watch.close();
      }
    },
  },
  {
    name: "the answer is recorded when its signal arrives (#1614)",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first, "pause-a", "run-1");
      const found: Promise<PauseRecord | undefined>[] = [];
      const listener = await listenerOn(second, () => {
        found.push(second.findByTenantIdAndPauseId(DEFAULT, "pause-a"));
      });
      try {
        await answered(first, "pause-a");
        await listener.until("run-1");
        expect(await found[0]).toMatchObject({ status: PauseStatus.Resolved });
      } finally {
        await listener.watch.close();
      }
    },
  },
  {
    name: "every open watch is told, and one that closed is not (#1614)",
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first, "pause-a", "run-1");
      const closed = await listenerOn(second);
      const [own, other] = [await listenerOn(first), await listenerOn(second)];
      try {
        await closed.watch.close();
        await answered(first, "pause-a");
        await Promise.all([own.until("run-1"), other.until("run-1")]);
        await lastTold(first, other);
        expect(closed.told).toEqual([]);
      } finally {
        await Promise.all([own.watch.close(), other.watch.close()]);
      }
    },
  },
];

/** What records no answer for the workers, each on a pause of its own that is open and due at `DEADLINE`. */
const SILENT: Readonly<Record<string, (store: Store, pauseId: string) => Promise<unknown>>> = {
  "an answer the caller continues itself": async (store, id) => {
    const at = BEFORE_DEADLINE;
    const resolved = await store.resolveByTenantIdAndPauseId(
      ...([DEFAULT, id, APPROVED_BY_MANAGER, at, NO_RECIPIENTS] as const),
    );
    expect(resolved).toBeDefined();
  },
  "an answer at the deadline": async (store, id) => {
    expect(await answered(store, id, DEADLINE)).toBeUndefined();
  },
  "an answer over a pause that changed since": async (store, id) => {
    const seen = await seenNow(store, id);
    const stale = { ...seen, trailLength: seen.trailLength + 1 };
    const at = BEFORE_DEADLINE;
    const refused = await store.resolveByTenantIdAndPauseId(
      ...([DEFAULT, id, APPROVED_BY_MANAGER, at, NO_RECIPIENTS, stale, true] as const),
    );
    expect(refused).toBeUndefined();
  },
  "an answer to a pause that is closed": async (store, id) => {
    const at = BEFORE_DEADLINE;
    await store.cancelByTenantIdAndPauseId(
      ...([DEFAULT, id, PauseResolution.Withdrawn, at, NO_RECIPIENTS] as const),
    );
    expect(await answered(store, id)).toBeUndefined();
  },
  "a channel's decision at once": (store, id) =>
    decideNow(store, id, APPROVED_BY_MANAGER, BEFORE_DEADLINE),
  "an answer its channel's poll found": async (store) => {
    await polled(store, "pause-polled", 5);
    await claim(store, "pause-polled", 6, 9, "mine");
    const seen = await seenNow(store, "pause-polled");
    const resolved = await store.resolveOnPollByTenantIdAndPauseId(
      ...([DEFAULT, "pause-polled", APPROVED_BY_MANAGER, minute(7), NO_RECIPIENTS] as const),
      ...(["mine", undefined, seen] as const),
    );
    expect(resolved).toMatchObject({ status: PauseStatus.Resolved });
  },
  "an expiry that decides": (store, id) =>
    store.expireByTenantIdAndPauseId(
      ...([DEFAULT, id, { answer: APPROVED_BY_MANAGER }, AFTER_DEADLINE, NO_RECIPIENTS] as const),
    ),
};

const SILENT_CASES: readonly ContractCase<Store>[] = Object.entries(SILENT).map(
  ([what, write]) => ({
    name: `${what} tells the workers nothing (#1614)`,
    capability: WATCH,
    run: async ({ first, second }: Instances): Promise<void> => {
      await opened(first, "pause-a", "run-1");
      const listener = await listenerOn(second);
      try {
        await write(first, "pause-a");
        await lastTold(first, listener);
        expect(listener.told).toStrictEqual([LAST_ROOT]);
      } finally {
        await listener.watch.close();
      }
    },
  }),
);

export const ANSWER_WATCH_CASES: readonly ContractCase<Store>[] = [...TOLD_CASES, ...SILENT_CASES];
