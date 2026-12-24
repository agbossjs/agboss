/**
 * Spec answer on `tokenize()` (2026-12-24): a token is bound to its tenant. Two tenants that hold one value under one secret hold two
 * tokens, wherever the token is written — in a step or outside one —, so nobody joins their records on a value.
 */
import { createHmac, hkdfSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inTenant } from "../../src/flow/context/tenant-scope.js";
import { Application } from "../../src/application/application.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { ExecutionStatus, Observer } from "../../src/index.js";
import type * as KeyHierarchy from "../../src/pii/key-hierarchy.js";
import { revealedText, tokenOf } from "../../src/pii/tokens.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { hours } from "../../src/units/index.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { answerOf, execute } from "../helpers/flow.js";
import { inTenantFrame } from "../helpers/frame.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { requestText, tokensIn } from "./boundary.helpers.js";
import { ContactPiiPolicy } from "./pii.fixture.js";
import {
  approvedRecipients,
  MailerAgent,
  MailStart,
  MailWorkflow,
  SendApprovedEmail,
} from "./tokens.fixture.js";

const EMAIL = "dana@acme.com";
const KEY = "one-secret";

/** The digest a token was cut from in 0.1.3: one key for every tenant. */
const digestOf013 = (root: string, text: string): string =>
  createHmac(
    "sha256",
    Buffer.from(
      hkdfSync("sha256", root, "agboss/pii-key-hierarchy", "agboss/pii/pseudonym/v2", 32),
    ),
  )
    .update(text)
    .digest("hex");

const release = vi.hoisted(() => ({ is013: false }));
vi.mock("../../src/pii/key-hierarchy.js", async (original) => {
  const real = await original<typeof KeyHierarchy>();
  const tenantDigestOf: typeof real.tenantDigestOf = (root, purpose, tenantId, text) =>
    release.is013 && purpose === real.PiiKeyPurpose.Pseudonym
      ? digestOf013(root, text)
      : real.tenantDigestOf(root, purpose, tenantId, text);
  // the masked texts a checkpoint keeps for reuse were under a label of their own
  const purposeDigestOf: typeof real.purposeDigestOf = (root, purpose, text) =>
    real.purposeDigestOf(
      root,
      purpose,
      release.is013 && purpose === real.PiiKeyPurpose.MaskCache ? `0.1.3 ${text}` : text,
    );
  return { ...real, tenantDigestOf, purposeDigestOf };
});

const tokenAt = (tenantId: string, value = EMAIL, key = KEY): string =>
  inTenant(tenantId, () => tokenOf("email", value, key, {}));

describe("the token of one value under one secret", () => {
  it("is another one at each tenant, and one within a tenant, in a step and outside one", async () => {
    const tenants = ["acme", "globex", "acme2", "acm", ""];
    expect(new Set(tenants.map((tenant) => tokenAt(tenant))).size).toBe(tenants.length);

    const inStep = await inTenantFrame("acme", () =>
      Promise.resolve(tokenOf("email", EMAIL, KEY, {})),
    );
    expect(inStep).toBe(tokenAt("acme"));
  });

  it("is made under HKDF of the purpose's label, then of the tenant", () => {
    const hmac = (key: string | Buffer, text: string): string =>
      createHmac("sha256", key).update(text).digest("hex");
    const derived = (root: string): Buffer =>
      Buffer.from(
        hkdfSync("sha256", root, "agboss/pii-key-hierarchy", "agboss-pii-tokenize-v1", 32),
      );
    const digest = hmac(derived(hmac(derived(KEY), "acme")), EMAIL);

    expect(tokenAt("acme")).toBe(`<email:${digest.slice(0, 16)}>`);
  });

  it("is kept through a rotation of the secret within its tenant only", () => {
    const known = { [tokenAt("acme", EMAIL, "old-secret")]: EMAIL };
    const rotated = (tenantId: string): string =>
      inTenant(tenantId, () => tokenOf("email", EMAIL, KEY, known, "old-secret"));

    expect(rotated("acme")).toBe(tokenAt("acme", EMAIL, "old-secret"));
    expect(rotated("globex")).toBe(tokenAt("globex"));
  });

  it("of 0.1.3 is turned back by the map that holds it, at any tenant", () => {
    const old = `<email:${digestOf013(KEY, EMAIL).slice(0, 16)}>`;

    expect(old).not.toBe(tokenAt("acme"));
    expect(inTenant("acme", () => revealedText(`to ${old}`, { [old]: EMAIL }).text)).toBe(
      `to ${EMAIL}`,
    );
  });
});

const told: unknown[] = [];

@Observer()
class TellingObserver {
  onExecutionStart(event: unknown): void {
    told.push(event);
  }
  onExecutionPause(event: unknown): void {
    told.push(event);
  }
  onExecutionResume(event: unknown): void {
    told.push(event);
  }
  onExecutionEnd(event: unknown): void {
    told.push(event);
  }
  onExecutionStop(event: unknown): void {
    told.push(event);
  }
  onExecutionCancel(event: unknown): void {
    told.push(event);
  }
  onExecutionError(event: unknown): void {
    told.push(event);
  }
  onModelStart(event: unknown): void {
    told.push(event);
  }
  onModelEnd(event: unknown): void {
    told.push(event);
  }
  onToolStart(event: unknown): void {
    told.push(event);
  }
  onToolEnd(event: unknown): void {
    told.push(event);
  }
}

const SECRET = "TENANT_TOKENS_PII_SECRET";

@Application({
  name: "tenant-tokens-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ keyed: false, pii: { secret: SECRET, previous: `${SECRET}_OLD` } }),
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel],
  observers: [TellingObserver],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class TenantTokensApplication {}

const file = sqliteFilePerTest();

/** Every text the database file holds, by table. */
function storedTexts(): Record<string, string> {
  const database = new DatabaseSync(file.path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    return Object.fromEntries(
      tables.map(({ name }) => {
        const rows = database.prepare(`SELECT * FROM "${name}"`).all();
        const cells = rows.flatMap((row) => Object.values(row));
        return [
          name,
          cells
            .map((cell) =>
              cell instanceof Uint8Array ? Buffer.from(cell).toString("utf8") : String(cell),
            )
            .join("\n"),
        ];
      }),
    );
  } finally {
    database.close();
  }
}

const emailTokensIn = (value: unknown): readonly string[] => [
  ...new Set(tokensIn(typeof value === "string" ? value : JSON.stringify(value), "email")),
];

describe("a run, all that is told and all that is kept of it", () => {
  const test = testWith(TenantTokensApplication, { storage: "listed" });
  beforeEach(() => {
    vi.stubEnv(SECRET, "app-key");
    told.length = 0;
    resetLogged();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    release.is013 = false;
    approvedRecipients.length = 0;
  });

  test("holds one token of the value at each tenant, and never the same one at two", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(MailerAgent);
    script.respondWith((request) => {
      const text = requestText(request);
      const [token = ""] = tokensIn(text, "email");
      return text.includes("sent")
        ? replyWith(`Sent to ${token}.`)
        : callTool(SendApprovedEmail, { to: token, body: "hi" });
    });
    const input = { text: `mail ${EMAIL}` };
    const seenAt = async (tenantId: string): Promise<Record<string, readonly string[]>> => {
      const from = { told: told.length, logged: logged.length, asked: script.requests.length };
      const tenant = { tenant: { tenantId } };
      const paused = await execute(app, MailStart, input, tenant);
      const listed = await app.listPauses({ tenantId });
      const done = await app.resume(answerOf(paused, { approved: true }), { tenantId });
      expect(done).toMatchObject({
        status: ExecutionStatus.Finished,
        output: { text: `Sent to ${EMAIL}.` },
      });
      // the next turn of the thread, stopped with a reason that names the value; one more, cancelled
      const again = await execute(app, MailStart, input, { ...tenant, threadId: paused.threadId });
      await app.stop(again.threadId, { tenantId, reason: `asked by ${EMAIL}` });
      const third = await execute(app, MailStart, input, tenant);
      await app.cancel(third.threadId, { tenantId, reason: `asked by ${EMAIL}` });
      const history = await app
        .resolve(ExecutionHistoryRepository)
        .findByTenantIdAndExecutionId(tenantId, paused.executionId);
      return {
        requests: emailTokensIn(script.requests.slice(from.asked).map(requestText).join("\n")),
        pending: emailTokensIn(paused.pending),
        listed: emailTokensIn(listed),
        history: emailTokensIn(history),
        told: emailTokensIn(told.slice(from.told)),
        logged: emailTokensIn(logged.slice(from.logged)),
      };
    };

    const acme = await seenAt("acme");
    const stored = Object.fromEntries(
      Object.entries(storedTexts()).map(([table, text]) => [table, emailTokensIn(text)]),
    );
    const globex = await seenAt("globex");

    const [own = ""] = acme.requests ?? [];
    const [other = ""] = globex.requests ?? [];
    expect(own).toMatch(/^<email:[0-9a-f]{16}>$/);
    expect(other).toMatch(/^<email:[0-9a-f]{16}>$/);
    expect(own).not.toBe(other);
    for (const [where, tokens] of Object.entries({ ...acme, ...stored }))
      expect([where, tokens.filter((token) => token !== own)]).toEqual([where, []]);
    for (const [where, tokens] of Object.entries(globex))
      expect([where, tokens.filter((token) => token !== other)]).toEqual([where, []]);
    // the token is there: a test that saw nothing of the run would pass for the wrong reason
    for (const seen of [acme, globex])
      for (const where of ["pending", "listed", "history", "told"])
        expect([where, seen[where]?.length]).toEqual([where, 1]);
    expect(Object.values(stored).filter((tokens) => tokens.length > 0).length).toBeGreaterThan(1);
  });

  test("paused before the upgrade turns its old token back: from its own map", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    release.is013 = true;
    const script = mockModel(MailerAgent);
    script.respondWith((request) => {
      const [token = ""] = tokensIn(requestText(request), "email");
      return script.requests.length === 1
        ? callTool(SendApprovedEmail, { to: token, body: "hi" })
        : replyWith(`Sent to ${token}.`);
    });
    const paused = await execute(app, MailStart, { text: `mail ${EMAIL}` });
    const [old] = emailTokensIn(paused.pending);

    release.is013 = false;
    const upgraded = await recoverApp();
    const done = await upgraded.resume(answerOf(paused, { approved: true }));
    const fresh = await execute(upgraded, MailStart, { text: `mail ${EMAIL}` });

    expect(approvedRecipients).toEqual([EMAIL]);
    expect(done.output).toEqual({ text: `Sent to ${EMAIL}.` });
    expect(old).toMatch(/^<email:/);
    // the resumed request is masked again, whole: it never holds a token of each release
    const [, resumed, later] = script.requests.map((request) =>
      emailTokensIn(requestText(request)),
    );
    expect(resumed).toHaveLength(1);
    expect(resumed).not.toContain(old);
    expect(later).toEqual(resumed);
    expect(emailTokensIn(fresh)).not.toContain(old);
  });
});

describe("tenants at once in one application", () => {
  const TENANTS = ["acme", "globex", "initech", "umbrella"];
  const exporter = new InMemorySpanExporter();
  beforeEach(() => {
    vi.stubEnv(SECRET, "app-key");
    vi.stubEnv("PII_TEST_PSEUDONYM_KEY", KEY);
    told.length = 0;
    exporter.reset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    approvedRecipients.length = 0;
  });

  it("each run's spans, events and records hold its own tenant's token only", async () => {
    const book = new ScriptBook();
    book.scriptOf("agent:mailer-agent").respondWith((request) => {
      const text = requestText(request);
      const [token = ""] = tokensIn(text, "email");
      return text.includes("sent")
        ? replyWith(`Sent to ${token}.`)
        : callTool(SendApprovedEmail, { to: token, body: "hi" });
    });
    const app = await createTestAppWith(TenantTokensApplication, {
      gateway: createScriptedGateway(book),
      tracerProvider: new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      }),
    });
    const seen = await Promise.all(
      TENANTS.map(async (tenantId) => {
        const input = { text: `mail ${EMAIL}` };
        const paused = await execute(app, MailStart, input, { tenant: { tenantId } });
        const listed = await app.listPauses({ tenantId });
        const done = await app.resume(answerOf(paused, { approved: true }), { tenantId });
        expect(done.output).toEqual({ text: `Sent to ${EMAIL}.` });
        return { tenantId, pending: paused.pending, listed };
      }),
    );
    await app.close();

    const spans = exporter.getFinishedSpans();
    const tenantOfTrace = new Map(
      spans.flatMap((span) => {
        const tenantId = span.attributes["agboss.tenant.id"];
        return typeof tenantId === "string" ? [[span.spanContext().traceId, tenantId]] : [];
      }),
    );
    for (const tenantId of TENANTS) {
      const own = [tokenAt(tenantId)];
      const ofTenant = seen.find((one) => one.tenantId === tenantId);
      const events = told.filter((event) => (event as { tenantId?: string }).tenantId === tenantId);
      const traced = spans.filter(
        (span) => tenantOfTrace.get(span.spanContext().traceId) === tenantId,
      );
      expect({
        pending: emailTokensIn(ofTenant?.pending),
        listed: emailTokensIn(ofTenant?.listed),
        events: emailTokensIn(events),
        spans: emailTokensIn(traced.map(({ attributes, events: said }) => [attributes, said])),
      }).toEqual({ pending: own, listed: own, events: own, spans: own });
    }
  });
});
