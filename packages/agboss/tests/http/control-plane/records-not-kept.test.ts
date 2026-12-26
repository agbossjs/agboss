/**
 * #1626: an application that keeps no execution records says so over the control plane, as the CLI does of a local one: an empty
 * export, or no figures at all, would read as "nothing ran". What the instance itself remembers of its ended executions needs no
 * records, so figures it does have are answered.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyTenantApp } from "../../../src/app/types.js";
import { Application } from "../../../src/application/application.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { ScriptBook } from "../../../src/testing/script-book.js";
import { createScriptedGateway } from "../../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours } from "../../../src/units/index.js";
import type { Class } from "../../../src/components/injection.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  DeskExecutionContext,
  DeskTenantContext,
  EvalDeskWorkflow,
  EvalEmailPiiPolicy,
} from "../../flow/fixtures/eval-desk.fixture.js";
import { auditsKept, kept, KeptLogger, listening } from "./application-fixture.js";
import { bearerAuthenticator, get, post, TOKENS, type Served } from "./listener-fixture.js";

const DESK = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [EvalDeskWorkflow],
  tenantContext: DeskTenantContext,
  executionContext: DeskExecutionContext,
  piiPolicies: [EvalEmailPiiPolicy],
  providers: [KeptLogger],
  budgets: TEST_BUDGETS,
};

@Application({ ...DESK, name: "forgetful-desk-application" })
class ForgetfulDeskApplication {}

@Application({
  ...DESK,
  name: "keeping-desk-application",
  retention: { executionRecords: hours(24) },
})
class KeepingDeskApplication {}

let app: AnyTenantApp;
let served: Served;
const serve = async (application: Class): Promise<void> => {
  app = await createTestAppWith(application, {
    processEnv: {},
    handleSignals: false,
    gateway: createScriptedGateway(new ScriptBook()),
  });
  served = await listening(controlPlaneHttpListener(app, { authenticator: bearerAuthenticator() }));
};
const exported = () =>
  post(served, "/control/v1/executions/export", TOKENS.admin, { tenantId: "acme" });
const listed = () => get(served, "/control/v1/executions?tenantId=acme", TOKENS.viewer);
const threadListed = () =>
  get(served, "/control/v1/executions?threadId=t1&tenantId=acme", TOKENS.viewer);
const one = () => get(served, "/control/v1/executions/e1?tenantId=acme", TOKENS.viewer);
const stats = () => get(served, "/control/v1/executions/stats?tenantId=acme", TOKENS.viewer);

beforeEach(() => {
  kept.length = 0;
});
afterEach(async () => {
  await served.stop();
  await app.close();
});

describe("#1626: an application that keeps no execution records", () => {
  it("refuses an export before it sends a line, a list, one by its id, and stats that have nothing to show", async () => {
    await serve(ForgetfulDeskApplication);

    for (const answer of [
      await exported(),
      await stats(),
      await listed(),
      await threadListed(),
      await one(),
    ])
      expect([answer.status, answer.body.error?.code]).toEqual([409, "records.not-kept"]);
    // the export was refused before it was attempted
    expect(auditsKept()).toMatchObject([
      {
        phase: "outcome",
        action: "executions.export",
        outcome: "refused",
        errorCode: "records.not-kept",
      },
    ]);
  });

  it("one that keeps them answers both, empty as they are, and stats say whose they are", async () => {
    await serve(KeepingDeskApplication);

    expect((await exported()).status).toBe(200);
    expect((await listed()).body.data).toEqual({ items: [] });
    expect((await one()).body.error?.code).toBe("records.not-found");
    const answer = await stats();
    expect(answer.status).toBe(200);
    expect(answer.body.data).toMatchObject({ instanceId: expect.stringMatching(/./u), stats: [] });
  });
});
