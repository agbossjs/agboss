import { expect } from "vitest";
import {
  ExecutionAuditEventKind,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  type ExecutionAuditEventRecord,
  type OutboundCallEventRecord,
  type ExecutionAuditLogRepository,
  type LeaseTakeoverRecord,
  type StepHandedOverRecord,
} from "../../infrastructure/execution-audit-log.repository.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import { seconds } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { auditEventKindCases } from "./execution-audit-log-kinds.cases.js";
import { auditLogSweepCases } from "./execution-audit-log-sweep.cases.js";
import { nulCaseName, NUL_TEXT } from "./nul-text.js";
import type { ContractTarget } from "./instance-context.js";

/** A takeover of `root-1` at `at` (ISO 8601). */
const takeover = (at: string, of: Partial<LeaseTakeoverRecord> = {}): LeaseTakeoverRecord => ({
  kind: ExecutionAuditEventKind.Takeover,
  occurredAt: at,
  tenantId: "default",
  rootExecutionId: "root-1",
  executionId: "root-1",
  scopeKey: "default:root-1",
  token: 2,
  holderInstanceId: "instance-2",
  reason: LeaseTakeoverReason.Recovered,
  previousHolderInstanceId: "instance-1",
  previousToken: 1,
  checkpointId: "checkpoint-7",
  ...of,
});

/** A hand-over of `root-1`'s step at `at`. */
const handedOver = (at: string): StepHandedOverRecord => ({
  kind: ExecutionAuditEventKind.HandedOver,
  occurredAt: at,
  tenantId: "default",
  rootExecutionId: "root-1",
  executionId: "root-1",
  scopeKey: "default:root-1",
  token: 1,
  holderInstanceId: "instance-1",
  reason: HandOverReason.Fenced,
  site: HandOverSite.Tool,
  step: { nodeId: "release-agent", visitNumber: 1, idempotencyKey: "root-1:release-agent:1:c1" },
  observedToken: 2,
});

/** A call of `root-1`'s step that left the system, reconciled at `at` (#505). */
const outboundCall = (at: string): OutboundCallEventRecord => ({
  kind: ExecutionAuditEventKind.OutboundCall,
  occurredAt: at,
  tenantId: "default",
  rootExecutionId: "root-1",
  executionId: "root-1",
  scopeKey: "default:root-1",
  token: 2,
  holderInstanceId: "instance-2",
  name: "charge",
  target: "payments",
  operation: "charge",
  status: OutboundCallStatus.Completed,
  attempt: 1,
  outcome: OutboundCallEventOutcome.Reconciled,
  step: { nodeId: "charge-action", visitNumber: 1, idempotencyKey: "root-1:charge-action:1" },
});

/** The lease token of a row that carries one. */
const tokenOf = (row: ExecutionAuditEventRecord): number | undefined =>
  "token" in row ? row.token : undefined;

/** Saves `rows` one after the other on `store`. */
async function saveAll(
  store: ExecutionAuditLogRepository,
  rows: readonly ExecutionAuditEventRecord[],
): Promise<void> {
  for (const row of rows) await store.save(row);
}

const NINE = "2026-01-05T09:00:00.000Z";
const NINE_ONE = "2026-01-05T09:01:00.000Z";

const AUDIT_EVENT_CASES: readonly ContractCase<ExecutionAuditLogRepository>[] = [
  {
    name: "a saved row is read back as it was, on the other instance",
    run: async ({ first, second }) => {
      await saveAll(first, [takeover(NINE), handedOver(NINE_ONE)]);

      const found = await second.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "default",
        "root-1",
      );

      expect(found).toEqual([takeover(NINE), handedOver(NINE_ONE)]);
    },
  },
  {
    name: "#505: an outbound call's row is read back as it was",
    run: async ({ first, second }) => {
      await saveAll(first, [outboundCall(NINE)]);

      const found = await second.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "default",
        "root-1",
      );

      expect(found).toEqual([outboundCall(NINE)]);
    },
  },
  {
    name: nulCaseName("a row's names"),
    run: async ({ first, second }) => {
      const row = { ...outboundCall(NINE), target: NUL_TEXT, operation: NUL_TEXT };
      await first.save(row);

      const found = await second.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "default",
        "root-1",
      );

      expect(found).toEqual([row]);
    },
  },
  {
    name: "rows come oldest first; rows of one moment in the order saved, whichever instance saved them",
    run: async ({ first, second }) => {
      await first.save(handedOver(NINE_ONE));
      await second.save(takeover(NINE, { token: 3 }));
      await first.save(takeover(NINE, { token: 4 }));

      const found = await first.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "default",
        "root-1",
      );

      expect(found.map((row) => [row.occurredAt, tokenOf(row)])).toEqual([
        [NINE, 3],
        [NINE, 4],
        [NINE_ONE, 1],
      ]);
    },
  },
  {
    name: "a tree's rows are its tenant's and its root's: another tenant or root finds none",
    run: async ({ first, second }) => {
      await saveAll(first, [
        takeover(NINE),
        takeover(NINE, { tenantId: "acme" }),
        takeover(NINE, { rootExecutionId: "root-2" }),
      ]);

      const other = await second.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "acme",
        "root-2",
      );
      const acme = await second.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "acme",
        "root-1",
      );

      expect(other).toEqual([]);
      expect(acme).toEqual([takeover(NINE, { tenantId: "acme" })]);
    },
  },
  {
    name: "the sweep removes the rows of an ended tree before its cutoff, a row at the cutoff is kept",
    run: async ({ clock, first, second }) => {
      await first.save(takeover(clock.now().toISOString()));
      await clock.advance(seconds(60));
      const cutoff = clock.now();
      await first.save(takeover(cutoff.toISOString(), { token: 3 }));

      const removed = await second.deleteExpired(cutoff, () => Promise.resolve(true));

      const found = await first.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
        "default",
        "root-1",
      );
      expect(found.map(tokenOf)).toEqual([3]);
      expect(removed).toBe(1);
    },
  },
];

/**
 * `ExecutionAuditLogRepository` (#501): the append-only audit log — a saved row is read back as
 * it was on any instance, a tree's rows oldest first (one moment's in the order saved), scoped by
 * tenant and root; the sweep removes what happened before its cutoff on the `Clock` of the trees
 * that have ended, never a live or paused tree's; every row kind, reason, site, outcome and optional field the core writes comes back as it was (#526).
 */
export function executionAuditLogContract(
  target: ContractTarget<ExecutionAuditLogRepository>,
): void {
  registerContract(
    "audit log contract",
    target,
    [{ cases: AUDIT_EVENT_CASES }, auditEventKindCases(), auditLogSweepCases()],
    pingOf,
  );
}
