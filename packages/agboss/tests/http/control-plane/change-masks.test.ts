/**
 * #1626 (review r3: G1, G4) against real applications with PII policies: an entry says who acted on what whatever the policies
 * mask, and one whose mask failed counts as not taken — nothing runs but an emergency, whose answer says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { Application } from "../../../src/application/application.js";
import { builtApplicationOf } from "../../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../../src/application/idempotency-key.js";
import type { Class } from "../../../src/components/injection.js";
import { PiiAction, PiiPolicy } from "../../../src/index.js";
import { ControlPlaneAuthResult } from "../../../src/http/control-plane/auth-result.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import type { ControlPlaneHttpOptions } from "../../../src/http/control-plane/options.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
  EvalEmailPiiPolicy,
} from "../../flow/fixtures/eval-desk.fixture.js";
import { auditsKept, kept, KeptLogger, listening } from "./application-fixture.js";
import { bearerAuthenticator, post, TOKENS, type Served } from "./listener-fixture.js";

const detector = { asked: 0 };

@PiiPolicy({ name: "down-pii-policy", description: "A detector down", action: PiiAction.mask() })
class DownPolicy {
  findMatches(): Promise<never> {
    detector.asked += 1;
    return Promise.reject(new Error("the detector is down"));
  }
}

@PiiPolicy({ name: "stuck-pii-policy", description: "A detector stuck", action: PiiAction.mask() })
class StuckPolicy {
  findMatches(): Promise<never> {
    detector.asked += 1;
    return new Promise(() => undefined);
  }
}

const base = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  providers: [KeptLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
};

@Application({ ...base, name: "email-desk-application", piiPolicies: [EvalEmailPiiPolicy] })
class EmailApplication {}
@Application({ ...base, name: "down-desk-application", piiPolicies: [DownPolicy] })
class DownApplication {}
@Application({ ...base, name: "stuck-desk-application", piiPolicies: [StuckPolicy] })
class StuckApplication {}

const clock = new VirtualClock();
let app: AnyTenantApp | undefined;
let served: Served | undefined;
beforeEach(() => {
  kept.length = 0;
  detector.asked = 0;
});
afterEach(async () => {
  await served?.stop();
  await app?.close();
  served = undefined;
  app = undefined;
});

async function serving(
  application: Class,
  authenticator: ControlPlaneHttpOptions["authenticator"] = bearerAuthenticator(),
): Promise<Served> {
  const options = {
    withoutIdempotencyKeys: true as const,
    processEnv: {},
    handleSignals: false,
    gateway: createScriptedGateway(new ScriptBook()),
  };
  const seams = {
    registersBuild: true,
    clock,
    idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
    piiTestKey: TEST_PSEUDONYM_KEY,
  };
  const built = await builtApplicationOf(application, options, seams);
  app = built.app;
  served = await listening(controlPlaneHttpListener(app, { authenticator }));
  return served;
}

/** What `work` answers, the clock going on meanwhile: every entry waits its own bound for a detector that hangs. */
async function whileTimePasses<TResult>(work: Promise<TResult>): Promise<TResult> {
  let isDone = false;
  void work.finally(() => {
    isDone = true;
  });
  await vi.waitFor(
    async () => {
      await clock.advance(seconds(5));
      expect(isDone).toBe(true);
    },
    { timeout: 10_000 },
  );
  return work;
}

const cancelHolds = (at: Served) =>
  post(at, "/control/v1/holds/cancel", TOKENS.admin, { all: true, tenantId: "acme" });
const audits = async (count: number) => {
  await vi.waitFor(() => {
    expect(auditsKept()).toHaveLength(count);
  });
  return auditsKept();
};

describe("#1626 G4: who acted on what is not the application's policies' to mask", () => {
  it("two operators known by an email stay two, and a thread id that holds one stays the thread's", async () => {
    const at = await serving(EmailApplication, {
      authenticate: ({ http }) =>
        ControlPlaneAuthResult.authenticated({
          actor: { id: String(http.headers["x-who"]) },
          roles: new Set(["operator"]),
          allowedTenants: "all",
        }),
    });
    for (const who of ["jane@acme.com", "mallory@acme.com"])
      await post(
        at,
        "/control/v1/threads/bob%40acme.com/stop",
        "t",
        { tenantId: "acme" },
        { "x-who": who },
      );
    const said = await audits(4);
    expect(said.map((entry) => [entry?.phase, entry?.actorId, entry?.threadId])).toEqual([
      ["attempted", "jane@acme.com", "bob@acme.com"],
      ["outcome", "jane@acme.com", "bob@acme.com"],
      ["attempted", "mallory@acme.com", "bob@acme.com"],
      ["outcome", "mallory@acme.com", "bob@acme.com"],
    ]);
  });
});

describe("#1626 G1: an entry whose mask failed was not taken", () => {
  it("a detector that rejects: a change is 503 and not made, an emergency runs and says it is degraded", async () => {
    const at = await serving(DownApplication);
    const refused = await cancelHolds(at);
    expect(detector.asked).toBeGreaterThan(0);
    expect([refused.status, refused.body.error?.code]).toEqual([503, "control.audit-unavailable"]);
    for (const verb of ["stop", "pause", "cancel"]) {
      const answer = await post(at, `/control/v1/threads/t1/${verb}`, TOKENS.admin, {
        tenantId: "acme",
      });
      expect(answer.headers.get("x-agboss-audit-degraded")).toBe("true");
      // the application was asked: it is the one that knows no such thread
      expect(answer.body.error?.code).toBe("execution.unknown-thread");
    }
    // what is the plane's own is said even so
    for (const entry of await audits(8))
      expect(entry).toMatchObject({
        actorId: "sre-alice",
        requestId: expect.any(String) as string,
      });
  });

  it("a detector that hangs: the change is 503 once the detector's time is over", async () => {
    const at = await serving(StuckApplication);
    const refused = await whileTimePasses(cancelHolds(at));
    expect(detector.asked).toBeGreaterThan(0);
    expect([refused.status, refused.body.error?.code]).toEqual([503, "control.audit-unavailable"]);
    // the stop writes what still waits for the detector
    await whileTimePasses(at.stop().then(() => app?.close()));
    served = undefined;
    app = undefined;
    expect(auditsKept().map((entry) => entry?.phase)).toEqual(["attempted", "outcome"]);
  });
});
