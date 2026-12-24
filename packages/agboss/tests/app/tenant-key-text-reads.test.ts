/**
 * #552 acceptance — a tenant id is a key's text at every API that takes one, the operator's reads
 * too: `app.auditLogOf`, `app.outboundCallsOf` and `app.pendingOutboundCallsOf`. On SQLite (and
 * PostgreSQL) `t\uD800` is stored as `t�`, so a read under a lone surrogate would be another
 * tenant's rows; any other refused text names no tenant that could exist. Each read refuses it with
 * `dto.invalid` naming `tenantId` and the rule, never the id, before the store is asked. And the
 * rejection event of such an id names the tenant `"default"`, as its documentation says — never the id.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { OutboundCallStatus, ValidationError } from "../../src/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { SqliteOutboundCallApplication } from "../infrastructure/sqlite/fixtures/sqlite-outbound-call.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { ChargeWorkflowStart, resetRuns } from "./fixtures/outbound-call.workflow.js";
import { frozenCharges, gateway, letChargesGo, resetGateway } from "./fixtures/payment-gateway.js";
import { REFUSED_KEYS } from "./fixtures/key-texts.js";
import {
  echoSeen,
  KeyEchoApplication,
  KeyedEffectStart,
  resetEchoSeen,
} from "./fixtures/key-echo.application.js";

sqliteFilePerTest();
const sqlite = testWith(SqliteOutboundCallApplication, { storage: "listed" });

beforeEach(() => {
  resetGateway();
  resetRuns();
  resetRecovery();
});

afterEach(letChargesGo);

/** The tenant whose rows a lone surrogate would read on a UTF-8 database. */
const REPLACED = "t�";

/** Every read of an operator that takes a tenant id. */
const reads = (app: TestApp, tenantId: string) =>
  [
    ["auditLogOf", () => app.auditLogOf({ tenantId, rootExecutionId: "execution-1" })],
    ["outboundCallsOf", () => app.outboundCallsOf({ tenantId, rootExecutionId: "execution-1" })],
    ["pendingOutboundCallsOf", async () => (await app.pendingOutboundCallsOf({ tenantId })).calls],
  ] as const;

const rejectionOf = (call: () => Promise<unknown>): Promise<unknown> =>
  call().then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#552 acceptance: a tenant id at the operator's reads", () => {
  sqlite(
    "a lone surrogate never reads t\\uFFFD's audit log, calls or pending calls: refused, the id not named",
    async ({ app }) => {
      gateway.gates.after = 1;
      const call = execute(
        app,
        ChargeWorkflowStart,
        { text: "order-7 alice@example.com" },
        { tenant: { tenantId: REPLACED } },
      );
      call.catch(() => undefined);
      await frozenCharges(1);
      expect((await app.pendingOutboundCallsOf({ tenantId: REPLACED })).calls).toEqual([
        expect.objectContaining({ status: OutboundCallStatus.Pending }),
      ]);

      for (const surrogate of ["t\uD800", "t\uDFFF"])
        for (const [read, made] of reads(app, surrogate)) {
          const error = await rejectionOf(made);
          expect(error, read).toBeInstanceOf(ValidationError.DtoInvalid);
          expect((error as Error).message, read).toContain("tenantId");
          expect((error as Error).message, read).toContain("(lone-surrogate)");
          expect((error as Error).message, read).not.toContain(surrogate);
        }
    },
  );

  sqlite.for(REFUSED_KEYS)(
    "%s (%s): refused at every read, naming tenantId and the rule, never the id",
    async ([, rule, tenantId], { app }) => {
      await app.ready();
      for (const [read, made] of reads(app, tenantId)) {
        const error = await rejectionOf(made);
        expect(error, read).toBeInstanceOf(ValidationError.DtoInvalid);
        const { message } = error as Error;
        expect(message, read).toContain("tenantId");
        expect(message, read).toContain(`(${rule})`);
        if (tenantId.length > 0) expect(message, read).not.toContain(tenantId);
      }
    },
  );

  sqlite("an accepted tenant id reads as before", async ({ app }) => {
    await app.ready();
    for (const [read, made] of reads(app, "acme")) expect(await made(), read).toEqual([]);
  });
});

const echo = testWith(KeyEchoApplication, { storage: "listed" });

describe("#552 acceptance, #568: the rejection event of a tenant id that is no key's text", () => {
  echo.for(REFUSED_KEYS.filter(([, , text]) => text.length >= 3))(
    '%s (%s): named "default", as the event\'s documentation says — never the id',
    async ([, , tenantId], { app }) => {
      resetEchoSeen();
      await rejectionOf(() =>
        execute(app, KeyedEffectStart, { text: "order:1" }, { tenant: { tenantId } }),
      );
      await rejectionOf(() =>
        app.resume({ pauseId: "p-1", decision: { approved: true } }, { tenantId, ownerId: "a" }),
      );
      await rejectionOf(() => app.cancel("thread-1", { tenantId }));

      expect(echoSeen.events).toHaveLength(3);
      for (const event of echoSeen.events)
        expect(event).toMatchObject({ code: "validation.dto-invalid", tenantId: "default" });
      expect(JSON.stringify(echoSeen.events)).not.toContain(JSON.stringify(tenantId).slice(1, -1));
    },
  );
});
