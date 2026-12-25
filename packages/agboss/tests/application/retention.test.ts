/**
 * #834 — `@Application({ retention })`: one group for every kind of row the application keeps,
 * checked at assembly (`[application.retention-invalid]`) and read by the recovery sweep, which
 * removes each kind past its own retention on the `Clock`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { DEFAULT_RETENTION, type RetentionOptions } from "../../src/application/retention.js";
import {
  CostLedgerRepository,
  ExecutionHistoryRepository,
  ExecutionAuditLogRepository,
  FencedEffectRepository,
  InMemoryFencedEffectRepository,
  MeshRequestRepository,
  OutboundCallRepository,
  PausedExecutionRepository,
} from "../../src/index.js";
import { A2ATaskRepository } from "../../src/stores/index.js";
import { testWith } from "../../src/testing/index.js";
import { days, hours, minutes, seconds, Ttl, type Milliseconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { ChargeWorkflow, resetFencedEffect } from "../app/fixtures/fenced-effect.workflow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

beforeEach(() => {
  resetFencedEffect();
});

const assembledWith = (retention: unknown, others: Readonly<Record<string, unknown>> = {}) => {
  @Application({
    name: "retention-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [ChargeWorkflow],
    budgets: TEST_BUDGETS,
    providers: [InMemoryFencedEffectRepository],
    // a JavaScript caller's value: what the type would refuse, the assembly refuses too
    ...(retention === undefined ? {} : { retention: retention as RetentionOptions }),
    ...(others as object),
  })
  class RetentionApplication {}
  return applicationOf(RetentionApplication, { withoutIdempotencyKeys: true });
};

describe("#834 AC1: one retention group", () => {
  it("the defaults: a day, a week for outbound calls, 30 minutes for mesh answers, no execution records", async () => {
    const assembled = await assembledWith(undefined);

    expect(assembled).toMatchObject({
      pauseRecordRetention: hours(24),
      auditLogRetention: hours(24),
      ledgerEntryRetention: hours(24),
      meshAnswerRetention: minutes(30),
    });
    expect(assembled.executionRecordRetention).toBeUndefined();
    expect(assembled.fullPayloadGraceWindow).toBeUndefined();
    expect(DEFAULT_RETENTION).not.toHaveProperty("executionRecords");
    expect(DEFAULT_RETENTION).not.toHaveProperty("fullPayloadGraceWindow");
  });

  it("fullPayloadGraceWindow (#865 AC1) is opt-in: Ttl.Forever leaves it unset, a duration sets it", async () => {
    const forever = await assembledWith({ fullPayloadGraceWindow: Ttl.Forever });
    const configured = await assembledWith({ fullPayloadGraceWindow: hours(72) });

    expect(forever.fullPayloadGraceWindow).toBeUndefined();
    expect(configured.fullPayloadGraceWindow).toBe(hours(72));
  });
});

describe("#1665: retention.experiments", () => {
  it("keeps a finished experiment and its pins 30 days by default, or as long as it says", async () => {
    expect((await assembledWith(undefined)).experimentRetention).toBe(days(30));
    expect((await assembledWith({ experiments: days(7) })).experimentRetention).toBe(days(7));
  });

  it.each([0, -1, Ttl.Forever, Ttl.None])("refuses %s: a positive duration", async (value) => {
    await expect(assembledWith({ experiments: value })).rejects.toThrow(
      /\[application\.retention-invalid\] its retention\.experiments is .*, not a positive duration/,
    );
  });
});

describe("#834 AC2: [application.retention-invalid]", () => {
  it.each([
    [0, "0"],
    [-1, "-1"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "Infinity"],
    ["1h", '"1h"'],
  ])("a pauseRecords of %s fails assembly", async (value, shown) => {
    await expect(assembledWith({ pauseRecords: value })).rejects.toThrow(
      `[application.retention-invalid] its retention.pauseRecords is ${shown}, not a positive duration`,
    );
  });

  it.each(["costLedgerEntries"])(
    "%s at the lease fails assembly: a mark, an intent or an entry would go before a zombie's write",
    async (field) => {
      await expect(assembledWith({ [field]: seconds(30) })).rejects.toThrow(
        `[application.retention-invalid] its retention.${field} is 30000 ms, not above the lease's 30000 ms`,
      );
    },
  );

  it("the others may be under the lease", async () => {
    const assembled = await assembledWith({ pauseRecords: seconds(5) });

    expect(assembled).toMatchObject({ pauseRecordRetention: seconds(5) });
  });

  it("a field it does not know is a typo, never a silent default", async () => {
    await expect(assembledWith({ ledgerEntries: hours(1) })).rejects.toThrow(
      "[application.retention-invalid] its retention.ledgerEntries is not a retention (pauseRecords, executionRecords, auditLog, costLedgerEntries, idleThreadTtl, fullPayloadGraceWindow, runTtl, sweepBudgetPerTick, executionStream, maxStreamEventsPerTree, experiments)",
    );
  });

  it.each([null, hours(1), [hours(1)]])("a retention of %s is not an object", async (value) => {
    await expect(assembledWith(value)).rejects.toThrow(
      /\[application\.retention-invalid\] its retention is .*, not an object of retentions/,
    );
  });

  it("every problem at once, with the fix", async () => {
    const assembly = assembledWith({ auditLog: 0, costLedgerEntries: seconds(1) });

    await expect(assembly).rejects.toThrow(/retention\.auditLog is 0, not a positive duration/);
    await expect(assembly).rejects.toThrow(
      /retention\.costLedgerEntries is 1000 ms, not above the lease's 30000 ms — @Application\(\{ retention: \{/,
    );
  });
});

describe("#834 AC2: a retention set where it was before is refused, never dropped for the default", () => {
  it.each([
    [{ pauseRecordRetention: hours(1) }, "pauseRecordRetention", "pauseRecords"],
    [{ executionRecordRetention: hours(720) }, "executionRecordRetention", "executionRecords"],
    [{ leaseEventRetention: hours(1) }, "leaseEventRetention", "auditLog"],
    [{ ledgerEntryRetention: hours(72) }, "ledgerEntryRetention", "costLedgerEntries"],
  ])("%o: its %s is gone, naming retention.%s", async (others, where, now) => {
    await expect(assembledWith(undefined, others)).rejects.toThrow(
      `[application.retention-invalid] its ${where} is gone — @Application({ retention: { ${now} } }) sets it now`,
    );
  });

  it("#889 AC2: retention.leaseEvents is refused naming retention.auditLog, never a silent default", async () => {
    const assembly = assembledWith({ leaseEvents: hours(1) });

    await expect(assembly).rejects.toThrow(
      "[application.retention-invalid] its retention.leaseEvents is renamed: the audit log's rows are kept for retention.auditLog —",
    );
    await expect(assembly).rejects.not.toThrow(/leaseEvents is not a retention/);
  });

  it("beyond a century is not a duration a cutoff can hold", async () => {
    await expect(assembledWith({ executionRecords: Number.MAX_SAFE_INTEGER })).rejects.toThrow(
      /retention\.executionRecords is 9007199254740991 ms, above a century \(3153600000000 ms\)/,
    );
    await expect(assembledWith({ executionRecords: hours(24 * 365 * 100) })).resolves.toMatchObject(
      {
        executionRecordRetention: hours(24 * 365 * 100),
      },
    );
  });

  it("executionRecords of 0 is refused, not read as unset", async () => {
    await expect(assembledWith({ executionRecords: 0 })).rejects.toThrow(
      "its retention.executionRecords is 0, not a positive duration",
    );
  });

  it("a Map or a class instance keeps no retentions: refused, not all defaults", async () => {
    await expect(assembledWith(new Map([["auditLog", hours(48)]]))).rejects.toThrow(
      /its retention is .*, not an object of retentions/,
    );
    await expect(assembledWith(Object.create(null) as object)).resolves.toMatchObject({
      pauseRecordRetention: hours(24),
    });
  });
});

const RETENTION = {
  pauseRecords: minutes(2),
  executionRecords: minutes(3),
  auditLog: minutes(4),
  costLedgerEntries: minutes(5),
  fullPayloadGraceWindow: minutes(6),
} as const satisfies RetentionOptions;

@Application({
  name: "kept-rows-application",
  version: "1.0.0",
  workflows: [ChargeWorkflow],
  budgets: TEST_BUDGETS,
  providers: [InMemoryFencedEffectRepository],
  retention: RETENTION,
})
class KeptRowsApplication {}

const kept = testWith(KeptRowsApplication);

describe("#834 AC1: the recovery sweep removes each kind past its own retention", () => {
  kept("each store is asked with now − its retention, on the Clock", async ({ app, clock }) => {
    await app.ready();
    const removals: [string, { mock: { calls: unknown[][] } }, Milliseconds][] = [
      [
        "pauseRecords",
        vi.spyOn(app.resolve(PausedExecutionRepository), "deleteByResolvedAtBefore"),
        RETENTION.pauseRecords,
      ],
      [
        "executionRecords",
        vi.spyOn(app.resolve(ExecutionHistoryRepository), "deleteExpired"),
        RETENTION.executionRecords,
      ],
      [
        "fullPayloadGraceWindow",
        vi.spyOn(app.resolve(ExecutionHistoryRepository), "compactPayloadsBefore"),
        RETENTION.fullPayloadGraceWindow,
      ],
      [
        "auditLog",
        vi.spyOn(app.resolve(ExecutionAuditLogRepository), "deleteExpired"),
        RETENTION.auditLog,
      ],
      [
        "costLedgerEntries",
        vi.spyOn(app.resolve(CostLedgerRepository), "deleteByMadeAtBefore"),
        RETENTION.costLedgerEntries,
      ],
      [
        "meshAnswers",
        vi.spyOn(app.resolve(MeshRequestRepository), "deleteExpired"),
        0 as Milliseconds, // each row carries its own expiry: the store is asked with now
      ],
    ];

    await clock.advance(seconds(31));
    const now = clock.now().getTime();

    for (const [field, removal, retention] of removals) {
      // (the audit log's sweep is also given the check of an ended tree: its first argument is the cutoff)
      expect({ field, calls: removal.mock.calls.map((call) => call.slice(0, 1)) }).toEqual({
        field,
        calls: expect.arrayContaining([[new Date(now - retention)]]) as unknown,
      });
    }
  });
});
