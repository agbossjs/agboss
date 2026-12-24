/**
 * #1843 — `app.settleOutboundCall` of an application: a charge whose outcome nobody knew ends the run; an
 * operator finds it among the pending calls and settles it. The ended run is not started again, the provider
 * is not asked, and what the operator writes is masked by the workflow's own policies. Until then the log and
 * the gauges say that the call waits.
 */
import { beforeEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { OutboundCallStatus } from "../../src/index.js";
import { ExecutionAuditEventKind } from "../../src/infrastructure/execution-audit-log.repository.js";
import { testWith } from "../../src/testing/index.js";
import { hours, minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { collect, instanceMeter, valueOf } from "../metrics/support/metric-reader.js";
import { rejectionOf } from "./fixtures/fence-takeover.js";
import {
  ChargeWorkflow,
  ChargeWorkflowStart,
  OutboundCallApplication,
  resetRuns,
} from "./fixtures/outbound-call.workflow.js";
import { frozenCharges, gateway, LookupMode, resetGateway } from "./fixtures/payment-gateway.js";

const test = testWith(OutboundCallApplication);
const TREE = { tenantId: "default", rootExecutionId: "execution-1" };

beforeEach(() => {
  resetGateway();
  resetRuns();
  resetLogged();
});

describe("#1843: app.settleOutboundCall", () => {
  test("a pending call of an ended run is settled: masked, audited, nothing sent or asked", async ({
    app,
    clock,
  }) => {
    gateway.gates.before = 1;
    gateway.lookup = LookupMode.Unknown;
    const run = rejectionOf(execute(app, ChargeWorkflowStart, { text: "order-7" }));
    await frozenCharges(1);
    await clock.advance(minutes(3));
    await run;
    const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
    const seen = { calls: gateway.calls.length, lookups: gateway.lookups.length };

    const settled = await app.settleOutboundCall({
      id: String(calls[0]?.idempotencyKey),
      outcome: "executed",
      result: { chargeId: "ch-7" },
      actor: { id: "ada" },
      reason: "ada@bank.example saw it in the books",
    });

    expect(settled).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '{"chargeId":"ch-7"}',
      settlement: { outcome: "executed", actor: { id: "ada" } },
    });
    expect(settled.settlement?.reason).toContain("saw it in the books");
    expect(settled.settlement?.reason).not.toContain("ada@bank.example");
    expect(await app.outboundCallsOf(TREE)).toEqual([settled]);
    expect((await app.pendingOutboundCallsOf({ tenantId: "default" })).calls).toEqual([]);
    expect((await app.auditLogOf(TREE)).at(-1)).toMatchObject({
      kind: ExecutionAuditEventKind.OutboundCallSettled,
      settledAs: "executed",
    });
    expect({ calls: gateway.calls.length, lookups: gateway.lookups.length }).toEqual(seen);
  });
});

@Application({
  name: "watched-calls-application",
  version: "1.0.0",
  workflows: [ChargeWorkflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  pendingCallWarningAfter: hours(2),
})
class WatchedCallsApplication {}

describe("#1843: a call of unknown outcome that nobody settles", () => {
  const meter = instanceMeter();
  const watched = testWith(WatchedCallsApplication, {
    instances: [{ meterProvider: meter.provider }],
  });
  const warnings = () => logged.filter((entry) => entry.code === "outbound-call.unsettled");

  watched(
    "is said after pendingCallWarningAfter, and counted until it is settled",
    async ({ app, clock }) => {
      gateway.gates.before = 1;
      gateway.lookup = LookupMode.Unknown;
      const run = rejectionOf(execute(app, ChargeWorkflowStart, { text: "order-7" }));
      await frozenCharges(1);
      await clock.advance(minutes(3));
      await run;
      const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
      const id = String(calls[0]?.idempotencyKey);
      expect(warnings()).toEqual([]);
      expect(valueOf(await collect(meter), "agboss.cluster.outbound_calls.pending")).toBe(1);

      await clock.advance(hours(2));
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({ level: "warn", tenantId: "default" });
      expect(warnings()[0]?.message).toContain(id);
      expect(
        valueOf(await collect(meter), "agboss.cluster.outbound_calls.oldest_pending.age"),
      ).toBeGreaterThanOrEqual(7200);

      await app.settleOutboundCall({
        id,
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "not in the books",
      });
      expect(valueOf(await collect(meter), "agboss.cluster.outbound_calls.pending")).toBe(0);
    },
  );
});
