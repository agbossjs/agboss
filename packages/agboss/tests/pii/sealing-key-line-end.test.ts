/**
 * #1619: a PII key that ends with a line break — a Kubernetes secret made from a file — is in use as it is: a store cannot hold
 * it, so it is rotated from its variable, the old key as `previousPiiSecret`, a new one in the store. What was sealed and
 * tokenized under the old key opens after the rotation; without the old key's line break it does not.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  env,
  secret,
  SqliteDriver,
} from "../../src/index.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { ContactPiiPolicy, PII_KEY_VARIABLE } from "./pii.fixture.js";
import {
  approvedRecipients,
  MailerAgent,
  MailStart,
  MailWorkflow,
  SendApprovedEmail,
} from "./tokens.fixture.js";

const file = sqliteFilePerTest();
const OLD = "key-of-a-file\n";
const processKeys = defineEnv({ old: secret("LINE_END_PII") });
const storeKeys = defineEnv({ current: secret("LINE_END_PII_2") });
const store: SecretSourceProvider = {
  kind: "own",
  describes: "own store",
  resolve: () => Promise.resolve({ value: "new-key-of-the-store" }),
};
const shared = {
  driver: SqliteDriver({ path: env("AGBOSS_SQLITE_TEST_PATH") }),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
};
const application = {
  name: "line-end-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel],
  budgets: TEST_BUDGETS,
};

@DatabaseStorage({ ...shared, name: "line-end-storage", piiSecret: processKeys.old })
class BeforeStorage {}
@Application({ ...application, storage: BeforeStorage })
class BeforeApplication {}

@DatabaseStorage({
  ...shared,
  name: "line-end-storage",
  piiSecret: storeKeys.current,
  previousPiiSecret: processKeys.old,
})
class RotatedStorage {}
@Application({
  ...application,
  storage: RotatedStorage,
  secrets: [configureSecrets(storeKeys, store, { current: { secretId: "pii", version: "1" } })],
})
class RotatedApplication {}

afterEach(() => {
  approvedRecipients.length = 0;
});

/** One deployment of the application: its scripted mailer, and what the mailer's model was sent. */
async function deployed(cls: new () => object, old: string) {
  const book = new ScriptBook();
  const requests: string[] = [];
  book.scriptOf("agent:mailer-agent").respondWith((request) => {
    const text = requestText(request);
    requests.push(text);
    const [token] = tokensIn(text, "email");
    return approvedRecipients.length === 0
      ? callTool(SendApprovedEmail, { to: token ?? "", body: "hi" })
      : replyWith(`sent to ${token ?? ""}`);
  });
  const app = await createTestAppWith(cls, {
    processEnv: {
      LINE_END_PII: old,
      AGBOSS_SQLITE_TEST_PATH: file.path,
      [PII_KEY_VARIABLE]: "policy-key",
    },
    cloudSecrets: true,
    handleSignals: false,
    gateway: createScriptedGateway(book),
  });
  return { app, requests };
}

describe("#1619: a sealing key that ends with a line break is rotated from its variable", () => {
  it("the checkpoint and the token made under it open after the rotation", async () => {
    const before = await deployed(BeforeApplication, OLD);
    const paused = await execute(before.app, MailStart, { text: "mail dana@acme.com" });
    expect(paused.status).toBe("paused");
    const [token] = tokensIn(before.requests.join(), "email");
    expect(token).toBeDefined();
    await before.app.close();

    const after = await deployed(RotatedApplication, OLD);
    const done = await after.app.resume(answerOf(paused, { approved: true }));

    expect(done.status).toBe("finished");
    // the token of the sealed checkpoint was revealed to the tool, and stays the thread's
    expect(approvedRecipients).toEqual(["dana@acme.com"]);
    expect(tokensIn(after.requests.join(), "email")).toEqual([token]);
    await after.app.close();
  });

  it("without its line break it is another key: the execution is held, nothing runs", async () => {
    const before = await deployed(BeforeApplication, OLD);
    const paused = await execute(before.app, MailStart, { text: "mail dana@acme.com" });
    await before.app.close();

    const after = await deployed(RotatedApplication, OLD.trim());
    const held = await after.app.resume(answerOf(paused, { approved: true }));

    expect(held).toMatchObject({ status: "paused", isHeld: true });
    expect(approvedRecipients).toEqual([]);
    await after.app.close();
  });
});
