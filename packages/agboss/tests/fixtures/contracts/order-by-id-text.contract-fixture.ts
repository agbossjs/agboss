// #825: the ordered listings' cases against stores that number their rows and order by the number's text: 10 before 2.
import {
  InMemoryOutboundCallRepository,
  type OutboundCallRecord,
  type Page,
} from "../../../src/index.js";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import type { ExecutionAuditEventRecord } from "../../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import {
  InMemoryExecutionRecordRepository,
  type ExecutionRecordStatusQuery,
} from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import type { PauseFilter, PausePage } from "../../../src/infrastructure/pause-notices.js";
import {
  PauseStatus,
  type PauseRecord,
} from "../../../src/infrastructure/paused-execution.repository.js";
import type { Turn } from "../../../src/turns/index.js";
import type { OutboundCallStatusQuery } from "../../../src/stores/index.js";
import {
  executionAuditLogContract,
  executionRecordContract,
  outboundCallContract,
  pausedExecutionContract,
  StoreCapability,
} from "../../../src/testing/contracts/index.js";
import { inMemoryOutboundCalls } from "../../infrastructure/contracts/outbound-call-stores.js";
import { inMemoryTarget, sharedInMemory } from "../../infrastructure/contracts/store-kinds.js";

/** The numbers a store gave its rows, by a row's key: from 1 as the rows come, never given again. */
class Numbers {
  readonly #given = new Map<string, number>();

  /** `rows`, listed in the order written, in the order of their numbers' text. */
  byText<TRow>(rows: readonly TRow[], keyOf: (row: TRow) => string) {
    return rows
      .map((row) => {
        const given = this.#given.get(keyOf(row)) ?? this.#given.size + 1;
        this.#given.set(keyOf(row), given);
        return { place: String(given), row };
      })
      .sort((one, other) => (one.place < other.place ? -1 : 1));
  }
}

/** The page of `limit` after `cursor` of rows in the order of their places' text. */
function pageOf<TRow>(
  rows: readonly { readonly place: string; readonly row: TRow }[],
  limit: number,
  cursor: string | undefined,
) {
  const left = rows.filter(({ place }) => cursor === undefined || place > cursor);
  const items = left.slice(0, limit);
  const next = left.length > limit ? items.at(-1)?.place : undefined;
  return { items: items.map(({ row }) => row), ...(next === undefined ? {} : { next }) };
}

/** More rows than a case writes. */
const ALL = 1000;

/** The calls' numbers, one count per database: both instances' stores share it. */
const callNumbers = new WeakMap<object, Numbers>();

class TextOrderedCalls extends InMemoryOutboundCallRepository {
  constructor(
    private readonly numbers: Numbers,
    ...parts: ConstructorParameters<typeof InMemoryOutboundCallRepository>
  ) {
    super(...parts);
  }

  override async findAllByTenantIdAndStatus(
    query: OutboundCallStatusQuery,
  ): Promise<Page<OutboundCallRecord>> {
    const { tenantId, status, limit = ALL, cursor } = query;
    // a limit the store refuses is refused
    await super.findAllByTenantIdAndStatus({ tenantId, status, limit });
    const all = await super.findAllByTenantIdAndStatus({ tenantId, status, limit: ALL });
    const rows = this.numbers.byText(all.items, (call) => JSON.stringify([tenantId, call.name]));
    const { items, next } = pageOf(rows, limit, cursor);
    return { items, ...(next === undefined ? {} : { nextCursor: next }) };
  }
}

abstract class TextOrderedPauses extends InMemoryPausedExecutionRepository {
  readonly #numbers = new Numbers();

  /** The page after `after` of the listing `read` gives, by the text of the pauses' numbers. */
  protected async pageByText(
    read: (limit: number) => Promise<PausePage>,
    limit: number,
    after: string | undefined,
  ): Promise<PausePage> {
    // a limit the store refuses is refused
    await read(limit);
    const keyOf = (pause: PauseRecord): string => JSON.stringify([pause.tenantId, pause.pauseId]);
    // every pause is numbered in the order inserted, whichever listing is read first
    const statuses = Object.values(PauseStatus);
    this.#numbers.byText((await super.findPageOfAllTenants({ statuses }, ALL)).pauses, keyOf);
    const rows = this.#numbers.byText((await read(ALL)).pauses, keyOf);
    const { items, next } = pageOf(rows, limit, after);
    return { pauses: items, ...(next === undefined ? {} : { next }) };
  }
}

class TextOrderedOpenPauses extends TextOrderedPauses {
  override findOpenAfter(after: string | undefined, limit: number): Promise<PausePage> {
    return this.pageByText((size) => super.findOpenAfter(undefined, size), limit, after);
  }
}

class TextOrderedTenantPauses extends TextOrderedPauses {
  override findPageByTenantId(
    tenantId: string,
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    const read = (size: number) => super.findPageByTenantId(tenantId, filter, size);
    return this.pageByText(read, limit, after);
  }
}

class TextOrderedClosedPauses extends TextOrderedPauses {
  override findClosedByResolvedAtBefore(
    cutoff: Date,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    const read = (size: number) => super.findClosedByResolvedAtBefore(cutoff, size);
    return this.pageByText(read, limit, after);
  }
}

class TextOrderedPausesOfAll extends TextOrderedPauses {
  override findPageOfAllTenants(
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    const read = (size: number) => super.findPageOfAllTenants(filter, size);
    return this.pageByText(read, limit, after);
  }
}

class TextOrderedRecords extends InMemoryExecutionRecordRepository {
  readonly #numbers = new Numbers();

  override async findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    const { status, limit = ALL, cursor } = query;
    const all = await super.findByStatus({ status, limit: ALL });
    const rows = this.#numbers.byText(all.items, (turn) => turn.id);
    const { items, next } = pageOf(rows, limit, cursor);
    return { items, ...(next === undefined ? {} : { nextCursor: next }) };
  }
}

/** Only a thread's last records are ordered by text. */
class TextOrderedTurns extends InMemoryExecutionRecordRepository {
  readonly #numbers = new Numbers();

  override async lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    const all = await super.lastTurns(tenantId, threadId, ALL);
    return this.#numbers
      .byText(all, (turn) => turn.id)
      .map(({ row }) => row)
      .slice(-limit);
  }
}

class TextOrderedAuditLog extends InMemoryExecutionAuditLogRepository {
  override async findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]> {
    const all = await super.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
      tenantId,
      rootExecutionId,
    );
    // no row leaves the log while a case reads it, so a row's place in it is its number
    const places = new Map(all.map((row, index) => [row, index]));
    return new Numbers()
      .byText(all, (row) => String(places.get(row)))
      .map(({ row }) => row)
      .sort((one, other) => one.occurredAt.localeCompare(other.occurredAt));
  }
}

outboundCallContract({
  ...inMemoryTarget((seam) => {
    const stores = inMemoryOutboundCalls(seam);
    const numbers = callNumbers.get(seam.database) ?? new Numbers();
    callNumbers.set(seam.database, numbers);
    const calls = new TextOrderedCalls(numbers, seam.storeClock, seam.database, stores.leases);
    return { ...stores, calls };
  }),
  name: "calls by text",
});
for (const [name, Store] of [
  ["open pauses by text", TextOrderedOpenPauses],
  ["a tenant's pauses by text", TextOrderedTenantPauses],
  ["every tenant's pauses by text", TextOrderedPausesOfAll],
  ["closed pauses by text", TextOrderedClosedPauses],
] as const)
  pausedExecutionContract({
    ...inMemoryTarget((seam) => sharedInMemory(seam, "paused", () => new Store())),
    name,
    capabilities: [StoreCapability.WatchAnswered],
  });
for (const [name, Store] of [
  ["records by text", TextOrderedRecords],
  ["last records by text", TextOrderedTurns],
] as const)
  executionRecordContract({
    ...inMemoryTarget((seam) =>
      sharedInMemory(
        seam,
        "records",
        () => new Store(seam.clock, randomIdGenerator, seam.database),
      ),
    ),
    name,
  });
executionAuditLogContract({
  ...inMemoryTarget(({ database }) => new TextOrderedAuditLog(database)),
  name: "audit rows by text",
});
