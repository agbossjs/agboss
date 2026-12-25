import { expect } from "vitest";
import {
  IdempotencyRunEventOutcome,
  OutboundCallEventOutcome,
  type ExecutionAuditEventRecord,
  type ExecutionAuditLogRepository,
} from "../../infrastructure/execution-audit-log.repository.js";
import type { ContractCase, ContractGroup } from "./define.js";
import {
  CALLS,
  callRow,
  EFFECTS,
  effectRow,
  FORKS,
  HAND_OVERS,
  NINE,
  TAKEOVERS,
  WITHHELD,
} from "./execution-audit-log-rows.js";

/**
 * The audit log's rows, every kind the core writes (#526 AC6, found by agbossjs/postgres#8): each
 * takeover reason, hand-over reason and site, fenced-effect and outbound-call outcome and status,
 * with every optional field and without — the #508 ones above all (`lease-closed` and
 * `superseded`, `closedLease`, `supersededBy`, `replayedFrom`). A store on a row schema of
 * before them rejects or loses them; it passes the cases above, and fails these.
 */

/** Saves `rows` on `writer`, then reads the tree on `reader`: what came back. */
async function roundTrip(
  writer: ExecutionAuditLogRepository,
  reader: ExecutionAuditLogRepository,
  rows: readonly ExecutionAuditEventRecord[],
): Promise<readonly ExecutionAuditEventRecord[]> {
  for (const row of rows) await writer.save(row);
  return reader.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", "root-1");
}

const roundTripCase = (
  name: string,
  rows: readonly ExecutionAuditEventRecord[],
): ContractCase<ExecutionAuditLogRepository> => ({
  name,
  run: async ({ first, second }) => {
    expect(await roundTrip(first, second, rows)).toEqual(rows);
  },
});

const KIND_CASES: readonly ContractCase<ExecutionAuditLogRepository>[] = [
  {
    name: "#1621: a row of a kind the store does not know neither fails the read of its tree nor is left out of it",
    run: async ({ first, second }) => {
      const [before, after] = CALLS;
      // what a later version of the core writes: more kinds than this one has
      const later = { ...FORKS[0], kind: "of-a-later-version" } as unknown;
      const rows = [before, later, after] as readonly ExecutionAuditEventRecord[];

      const found = await roundTrip(first, second, rows);

      expect(found).toHaveLength(3);
      expect([found[0], found[2]]).toEqual([before, after]);
      expect(found[1]).toMatchObject({ occurredAt: NINE, executionId: "root-1" });
    },
  },
  {
    name: "#526 AC6: every row kind, reason, site, outcome and status the core writes is read back as it was, in the order saved",
    run: async ({ first, second }) => {
      const rows = [...TAKEOVERS, ...HAND_OVERS, ...EFFECTS, ...CALLS, ...WITHHELD, ...FORKS];

      expect(await roundTrip(first, second, rows)).toEqual(rows);
    },
  },
  roundTripCase("#508: a lease-closed row keeps the lease it closed (closedLease)", [
    callRow(OutboundCallEventOutcome.LeaseClosed),
  ]),
  roundTripCase(
    "#508: a superseded row keeps the attempt that took the intent over (supersededBy)",
    [callRow(OutboundCallEventOutcome.AttemptSuperseded)],
  ),
  roundTripCase(
    "#508: a business key's replay keeps the step it replayed (replayedFrom), on a fenced-effect row and an outbound-call row",
    [effectRow(IdempotencyRunEventOutcome.Replayed), callRow(OutboundCallEventOutcome.Replayed)],
  ),
  {
    name: "#501: a refused fenced-effect row keeps the token it observed; a row without an optional field comes back without it — absent, never null",
    run: async ({ first, second }) => {
      const rows = [
        effectRow(IdempotencyRunEventOutcome.Ran),
        effectRow(IdempotencyRunEventOutcome.Refused),
        ...TAKEOVERS.slice(1, 2),
      ];

      const found = await roundTrip(first, second, rows);

      expect(found).toEqual(rows);
      for (const field of ["writtenToken", "replayedFrom", "observedToken"])
        expect(found[0] !== undefined && field in found[0], field).toBe(false);
      expect(found[2] !== undefined && "previousHolderInstanceId" in found[2]).toBe(false);
    },
  },
];

/** The cases of every row kind, as a group of the audit log contract. */
export const auditEventKindCases = (): ContractGroup<ExecutionAuditLogRepository> => ({
  title: "every row the core writes",
  cases: KIND_CASES,
});
