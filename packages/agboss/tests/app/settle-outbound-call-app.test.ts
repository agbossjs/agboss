/**
 * #1843 — `app.settleOutboundCall` of an application: a charge whose outcome nobody knew ends the run; an
 * operator finds it among the pending calls and settles it. The ended run is not started again, the provider
 * is not asked, and what the operator writes is masked by the workflow's own policies.
 */
import { beforeEach, describe, expect } from "vitest";
import { OutboundCallStatus } from "../../src/index.js";
import { ExecutionAuditEventKind } from "../../src/infrastructure/execution-audit-log.repository.js";
import { testWith } from "../../src/testing/index.js";
import { minutes } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { rejectionOf } from "./fixtures/fence-takeover.js";
import {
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
