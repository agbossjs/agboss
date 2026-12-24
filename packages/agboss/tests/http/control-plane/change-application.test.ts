/**
 * #1626 (review r2: F2, F5b) against a real application, not a recording one: its own tenant gate decides about a change that
 * names no tenant, and a `Logger` that throws — which the application's log pipeline tells the process and swallows — is
 * known to the control plane before it changes anything.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { Application } from "../../../src/application/application.js";
import { Injectable } from "../../../src/components/decorators.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { Logger, type LogEntry } from "../../../src/infrastructure/logger.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
  EvalEmailPiiPolicy,
} from "../../flow/fixtures/eval-desk.fixture.js";
import { bearerAuthenticator, post, TOKENS } from "./listener-fixture.js";

const log = { isDown: false, entries: [] as LogEntry[] };

@Injectable()
class FailingLogger extends Logger {
  write(entry: LogEntry): void {
    if (log.isDown) throw new Error("the sink is down");
    log.entries.push(entry);
  }
}

@Application({
  name: "audited-desk-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  piiPolicies: [EvalEmailPiiPolicy],
  providers: [FailingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class AuditedDeskApplication {}

let app: AnyTenantApp;
let server: Server;
let served: { readonly origin: string; readonly stop: () => Promise<void> };
beforeEach(async () => {
  log.isDown = false;
  log.entries.length = 0;
  app = await createTestAppWith(AuditedDeskApplication, {
    processEnv: {},
    handleSignals: false,
    gateway: createScriptedGateway(new ScriptBook()),
  });
  server = createServer(controlPlaneHttpListener(app, { authenticator: bearerAuthenticator() }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  served = {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
});
afterEach(async () => {
  await served.stop();
  await app.close();
});

const asAdmin = (path: string, body: unknown = {}) =>
  post(served, `/control/v1${path}`, TOKENS.admin, body);

describe("#1626: the changing routes over an application of many tenants", () => {
  it.each([
    ["/threads/t1/cancel", {}],
    ["/threads/t1/stop", { dryRun: true }],
    ["/threads/t1/unpause", {}],
    ["/threads/t1/steer", { instruction: "go" }],
    ["/pauses/p1/answer", { reply: "yes" }],
    ["/pauses/p1/timeout", { clear: true, dryRun: true }],
    ["/holds/cancel", { all: true }],
    ["/executions/e1/feedback", { score: 1, kind: "k" }],
    ["/outbound-calls/c1/settle", { outcome: "executed", reason: "in the books" }],
  ])(
    "%s %j without a tenant is refused by the application, never run as default",
    async (path, body) => {
      const answer = await asAdmin(path, body);
      expect([answer.status, answer.body.error?.code]).toEqual([400, "validation.tenant-required"]);
    },
  );

  it("a named tenant passes the gate", async () => {
    const answer = await asAdmin("/holds/cancel", { all: true, tenantId: "acme" });
    expect(answer).toMatchObject({ status: 200, body: { data: { matched: 0 } } });
  });
});

describe("#1626 F5b: the application's own Logger is down", () => {
  it("a change that is no emergency is 503, one that is says its audit is degraded", async () => {
    await asAdmin("/holds/cancel", { all: true, tenantId: "acme" });
    const audited = log.entries.filter((entry) => entry.code === "control.audit");
    expect(audited[0]).toMatchObject({
      tenantId: "acme",
      attributes: { phase: "attempted", action: "holds.cancel", actorId: "sre-alice", all: true },
    });

    log.isDown = true;
    const refused = await asAdmin("/holds/cancel", { all: true, tenantId: "acme" });
    expect([refused.status, refused.body.error?.code]).toEqual([503, "control.audit-unavailable"]);
    const stopped = await asAdmin("/threads/t1/cancel", { tenantId: "acme" });
    expect(stopped.headers.get("x-agboss-audit-degraded")).toBe("true");
    expect(stopped.body.error?.code).not.toBe("control.audit-unavailable");
  });
});
