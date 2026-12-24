/**
 * Several tenants at once in one application (spec answer on `tokenize()`, 2026-12-24): a recorded answer and a log line hold their own
 * tenant's token only, also when the work waits in a queue. Spans, events and pauses: `tenant-tokens.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import { StreamEventKind } from "../../src/index.js";
import { inTenant } from "../../src/flow/context/tenant-scope.js";
import { tokenOf } from "../../src/pii/tokens.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { streamWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { minutes } from "../../src/units/index.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  loggingApplication,
  LoggingStart,
  script,
  SecretCodePolicy,
} from "../logging/logging.fixture.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { ContactPiiPolicy, PII_KEY_VARIABLE } from "./pii.fixture.js";
import { MailStart, MailWorkflow } from "./tokens.fixture.js";

const EMAIL = "dana@acme.com";
const KEY = "one-secret";
const TENANTS = ["acme", "globex", "initech", "umbrella"];

const tokenAt = (tenantId: string): string =>
  inTenant(tenantId, () => tokenOf("email", EMAIL, KEY, {}));

/** Records its streams; the second policy's detector answers later, so the masking of a text waits. */
@Application({
  name: "tenants-at-once-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy, SecretCodePolicy],
  channels: [ChatAppChannel],
  budgets: TEST_BUDGETS,
  retention: { executionStream: minutes(10) },
})
class TenantsAtOnceApplication {}

describe("tenants at once in one application", () => {
  beforeEach(() => {
    vi.stubEnv(PII_KEY_VARIABLE, KEY);
    resetLogged();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    script.run = () => undefined;
  });

  it("a streamed answer is recorded with its own tenant's token, and its caller reads the value", async () => {
    const book = new ScriptBook();
    book.scriptOf("agent:mailer-agent").respondWith((request) => {
      const [token = ""] = tokensIn(requestText(request), "email");
      return streamWith(["Sent to ", token.slice(0, 5), token.slice(5), " and ", "filed."]);
    });
    const app = await createTestAppWith(TenantsAtOnceApplication, {
      gateway: createScriptedGateway(book),
    });

    const seen = await Promise.all(
      TENANTS.map(async (tenantId) => {
        const said: string[] = [];
        const done = await execute(
          app,
          MailStart,
          { text: `mail ${EMAIL}` },
          {
            tenant: { tenantId },
            onStream: (event) => {
              if (event.kind === StreamEventKind.TextDelta) said.push(event.delta);
            },
          },
        );
        const recorded: string[] = [];
        const events = app.watchExecution(done.executionId, { tenantId, follow: false });
        for await (const { event } of events)
          if (event.kind === "text-delta") recorded.push(event.delta);
        return { said: said.join(""), recorded: recorded.join("") };
      }),
    );
    await app.close();

    expect(seen).toEqual(
      TENANTS.map((tenantId) => ({
        said: `Sent to ${EMAIL} and filed.`,
        recorded: `Sent to ${tokenAt(tenantId)} and filed.`,
      })),
    );
  });

  it("a step's log line holds its own tenant's token", async () => {
    script.run = async (log) => {
      log.info("mail.queued", `to ${EMAIL}`);
      await Promise.resolve();
      log.info("mail.sent", `to ${EMAIL}`);
    };
    const app = await createTestAppWith(
      loggingApplication({
        providers: [RecordingLogger],
        piiPolicies: [ContactPiiPolicy, SecretCodePolicy],
      }),
    );
    await Promise.all(
      TENANTS.map((tenantId) =>
        execute(app, LoggingStart, { text: "log" }, { tenant: { tenantId } }),
      ),
    );
    await app.close();

    const lines = logged.filter(({ code }) => code.startsWith("mail."));
    for (const tenantId of TENANTS)
      expect(
        lines.filter((line) => line.tenantId === tenantId).map(({ message }) => message),
      ).toEqual([`to ${tokenAt(tenantId)}`, `to ${tokenAt(tenantId)}`]);
  });
});
