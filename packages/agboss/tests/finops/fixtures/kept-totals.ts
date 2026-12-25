import { vi, type MockInstance } from "vitest";
import { ExecutionRecordRepository } from "../../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import type { TestApp } from "../../../src/testing/test-app.js";

/** What each store says one execution cost. */
interface KeptTotals {
  readonly ledger: number;
  readonly history: number | undefined;
  readonly turn: number | undefined;
}

const watchSaved = (): MockInstance<InMemoryExecutionHistoryRepository["save"]> =>
  vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");

let watched: ReturnType<typeof watchSaved> | undefined;

/** The last history saved since the totals are watched. */
export const lastSaved = (): ExecutionHistoryRecord | undefined => watched?.mock.calls.at(-1)?.[0];

/** What the ledger, the last saved history and the turn say, watched from the call on, of the thread's one execution. */
export function keptTotals(thread: string): (app: TestApp) => Promise<KeptTotals> {
  const saved = watchSaved();
  watched = saved;
  const ledger = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  return async (app: TestApp) => {
    const [turn] = await app.resolve(ExecutionRecordRepository).lastTurns("default", thread, 1);
    return {
      // an entry is added once by its id, however often it is written
      ledger: [
        ...new Map(
          ledger.mock.calls.flatMap(([, entries]) =>
            entries.map(({ ledgerId, costUsd }) => [ledgerId, costUsd] as const),
          ),
        ).values(),
      ].reduce((sum, costUsd) => sum + costUsd, 0),
      history: saved.mock.calls.at(-1)?.[0].spend.totalUsd,
      turn: turn?.costUsd,
    };
  };
}

/** The same amount everywhere. */
export const everywhere = (total: number): KeptTotals => ({
  ledger: total,
  history: total,
  turn: total,
});
