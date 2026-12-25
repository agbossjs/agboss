/**
 * #1763 (review-014 L4) — an A2A peer's sensitive contract fields never rest in clear in the outbound calls: with a
 * `piiSecret` the stored row's request and result are sealed, the history and an operator's reads show the
 * placeholder, and what the framework itself reads (a replay, a reconcile) is the value as it was recorded.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  Action,
  Application,
  ExecutionStatus,
  Idempotency,
  OutboundCallRepository,
  OutboundCallStatus,
  OutboundRecovery,
  PiiAction,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type OutboundCallRecord,
  type Tracked,
} from "../../src/index.js";
import { AgentEvent } from "@a2a-js/sdk/server";
import { historyRecordsOf, openExecutionHistory } from "../../src/internal.js";
import type { ExecutionHistoryRecord } from "../../src/stores/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import { executionHistoryRecordOfJson } from "../../src/infrastructure/stored-history.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { days, hours, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { placedSecretOf } from "../pii/support/placed-secret.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AGENT_URL, SdkAgent, agentMessage, dataPart } from "../a2a/client/support/sdk-agent.js";

const CARD = "4111-1111-1111-1111";
const PIN = "pin-9731";

class ChargeAskDto {
  @Text({ prompt: "what to charge" })
  text!: string;

  @Text({ prompt: "the card number", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

class ChargeReplyDto {
  @Text({ prompt: "what was done" })
  text!: string;

  @Text({ prompt: "the card's pin", sensitive: PiiAction.mask() })
  pin!: string;
}

/** A stateless answer: the call's stored result holds the message, so the pin too. */
const agent = new SdkAgent({
  script: async (context, bus) => {
    bus.publish(
      AgentEvent.message(agentMessage(context, [dataPart({ text: "charged", pin: PIN })])),
    );
    bus.finished();
  },
});

/** What a payment gateway refuses the charge with, when it is asked. */
const refusing: { text: string | undefined } = { text: undefined };

/** What the action gives the peer that its contract does not have, and pays with. */
const extra: { fields: Readonly<Record<string, unknown>> } = { fields: {} };

@A2AAgent({
  name: "sealed-desk-agent",
  url: AGENT_URL,
  input: ChargeAskDto,
  output: ChargeReplyDto,
  costPerCall: usd(0),
})
class SealedDeskAgent extends A2AClient<ChargeAskDto, ChargeReplyDto> {
  constructor() {
    super({ fetcher: (input, init) => agent.fetcher(input, init) });
  }
}

const answers: unknown[] = [];

@Action({
  timeout: seconds(30),
  name: "sealed-charge-action",
  description: "Charges through the peer",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { message: WorkflowStartTextDto },
  deps: [SealedDeskAgent, Idempotency],
})
class SealedChargeAction {
  constructor(
    private readonly peer: SealedDeskAgent,
    private readonly idempotency: Idempotency,
  ) {}

  async execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<void> {
    // with more fields than the peer's contract has, when a test asks for them: the call is made, they are never sent
    const ask = {
      text: message.text,
      cardNumber: CARD,
      ...extra.fields,
    };
    const { text } = refusing;
    if (text !== undefined)
      await this.idempotency.sendOnce({
        name: "pay",
        target: "gateway",
        operation: "charge",
        request: ask,
        timeout: seconds(5),
        ttl: hours(48),
        send: () => Promise.reject(new Error(text)),
        isDefiniteFailure: () => true,
        recovery: OutboundRecovery.permanentLookup<never>(() =>
          Promise.reject(new Error("not asked")),
        ),
      });
    answers.push(await this.peer.execute(ask, { key: "charge" }));
    // the same call again in the step: replayed from the stored result
    answers.push(await this.peer.execute(ask, { key: "charge" }));
  }
}

@WorkflowStart({
  name: "sealed-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
class SealedStart {}

@WorkflowFinish({
  name: "sealed-workflow-finish",
  description: "Done",
  output: WorkflowStartTextDto,
})
class SealedFinish {}

@Workflow({
  name: "sealed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [SealedDeskAgent],
  flow: [onStart(SealedStart).toAction(SealedChargeAction).toFinish(SealedFinish)],
})
class SealedWorkflow {}

@Application({
  name: "sealed-calls-application",
  version: "1.0.0",
  storage: sqliteTestStorage({ pii: { secret: "SEALED_CALLS_PII_SECRET" } }),
  workflows: [SealedWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class SealedCallsApplication {}

const dir = mkdtempSync(join(tmpdir(), "agboss-sealed-calls-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const envOf = (file: string): NodeJS.ProcessEnv => ({
  AGBOSS_SQLITE_TEST_PATH: join(dir, file),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "sealed-calls-test-idempotency-secret-0123456789",
  SEALED_CALLS_PII_SECRET: "sealed-calls-test-pii-secret-0123456789",
});

const started = (file: string) =>
  createTestAppWith(SealedCallsApplication, { processEnv: envOf(file), handleSignals: false });

/** The rows' records as the file holds them. */
function rowsOf(file: string): readonly string[] {
  const database = new DatabaseSync(join(dir, file), { readOnly: true });
  try {
    return database
      .prepare("SELECT record FROM outbound_calls ORDER BY seq")
      .all()
      .map((row) => String(row.record));
  } finally {
    database.close();
  }
}

const expectClear = (text: string | undefined): void => {
  expect(text).not.toContain(CARD);
  expect(text).not.toContain(PIN);
};

/** The one call of `rootExecutionId` as an operator reads it. */
const expectShownMasked = (calls: readonly OutboundCallRecord[], rootExecutionId: string): void => {
  expect(calls).toMatchObject([
    {
      target: "sealed-desk-agent",
      workflow: "sealed-workflow",
      status: OutboundCallStatus.Completed,
      rootExecutionId,
      request: expect.stringMatching(/charge 10 USD.*<card-number>/u) as string,
      result: expect.stringContaining("<pin>") as string,
    },
  ]);
  expectClear(JSON.stringify(calls));
};

/** Every record the application's history kept, read as an operator's export does. */
async function keptRecordsOf(file: string): Promise<readonly ExecutionHistoryRecord[]> {
  const opened = await openExecutionHistory(SealedCallsApplication, { processEnv: envOf(file) });
  try {
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "default" };
    const kept: ExecutionHistoryRecord[] = [];
    for await (const record of historyRecordsOf(opened.history, reading)) kept.push(record);
    return kept;
  } finally {
    await opened.close();
  }
}

beforeEach(() => {
  answers.length = 0;
  refusing.text = undefined;
  extra.fields = {};
  agent.received.length = 0;
  agent.loseSendAnswers = 0;
});

describe("#1763: an A2A call's raw request and result", () => {
  it("rest sealed in the row, masked in the history and in app.outboundCallsOf; the framework reads them open", async () => {
    const app = await started("answered.db");
    try {
      const output = await execute(app, SealedStart, { text: "charge 10 USD" });
      expect(output.status).toBe(ExecutionStatus.Finished);
      // the peer got the value, and the replay gave the stored answer whole
      expect(JSON.stringify(agent.received[0]?.parts)).toContain(CARD);
      expect(agent.received.filter(({ method }) => method === "SendMessage")).toHaveLength(1);
      expect(answers).toEqual([
        { text: "charged", pin: PIN },
        { text: "charged", pin: PIN },
      ]);

      const tree = { tenantId: "default", rootExecutionId: output.executionId };

      // what the framework reads through the container's store is the value as recorded
      const [open] = await app
        .resolve(OutboundCallRepository)
        .findAllByTenantIdAndRootExecutionId(tree.tenantId, tree.rootExecutionId);
      expect(open?.request).toContain(CARD);
      expect(open?.result).toContain(PIN);

      expectShownMasked(await app.outboundCallsOf(tree), output.executionId);
    } finally {
      await app.close();
    }

    const [row, ...rest] = rowsOf("answered.db");
    expect(rest).toEqual([]);
    expectClear(row);
    // sealed whole, not only its sensitive fields
    expect(row).not.toContain("charge 10 USD");
    expect(row).not.toContain("charged");

    const [record, ...more] = await keptRecordsOf("answered.db");
    expect(more).toEqual([]);
    // the mark of a record whose calls no key opened is read back from a store's JSON (spec-014 L4 r2)
    const marked = { ...record, outboundCallsUnreadable: true };
    expect(executionHistoryRecordOfJson(JSON.parse(JSON.stringify(marked)))).toMatchObject({
      outboundCallsUnreadable: true,
    });
    expectClear(JSON.stringify(record));
    expect(record).toMatchObject({
      outboundCalls: [
        {
          request: expect.stringContaining("<card-number>") as string,
          result: expect.stringContaining("<pin>") as string,
        },
      ],
    });
  });

  it("a call left pending: sealed in the row, masked in app.pendingOutboundCallsOf", async () => {
    agent.loseSendAnswers = 10;
    const app = await started("pending.db");
    try {
      const held = await execute(app, SealedStart, { text: "charge 10 USD" });
      expect(held).toMatchObject({ isHeld: true, holdReason: "effect-outcome-unknown" });
      expectClear(JSON.stringify(held));

      const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
      expect(calls).toHaveLength(1);
      expectClear(JSON.stringify(calls));
      expect(calls[0]?.request).toContain("<card-number>");
    } finally {
      await app.close();
    }
    const rows = rowsOf("pending.db");
    expect(rows).toHaveLength(1);
    expectClear(rows[0]);
  });

  it("a gateway's refusal that quotes the request: sealed in the row, hidden in the history and in app.outboundCallsOf", async () => {
    refusing.text = `invalid cardNumber ${CARD}`;
    const app = await started("refused.db");
    try {
      await expect(execute(app, SealedStart, { text: "charge 10 USD" })).rejects.toThrow();
      const { rootExecutionId } = JSON.parse(rowsOf("refused.db")[0] ?? "") as OutboundCallRecord;

      const tree = { tenantId: "default", rootExecutionId };
      const store = app.resolve(OutboundCallRepository);
      const [open] = await store.findAllByTenantIdAndRootExecutionId("default", rootExecutionId);
      expect(open?.failure?.message).toContain(CARD);

      const shown = await app.outboundCallsOf(tree);
      expect(shown).toMatchObject([{ status: OutboundCallStatus.Failed }]);
      expectClear(JSON.stringify(shown));
    } finally {
      await app.close();
    }
    const rows = rowsOf("refused.db");
    expect(rows).toHaveLength(1);
    expectClear(rows[0]);
    const [record] = await keptRecordsOf("refused.db");
    expect(record?.outboundCalls).toHaveLength(1);
    expectClear(JSON.stringify(record?.outboundCalls));
  });

  it("an input one field wider than the peer's contract: the card is in no part of the kept record", async () => {
    extra.fields = { orderId: "42" };
    const app = await started("wider.db");
    try {
      const output = await execute(app, SealedStart, { text: "charge 10 USD" });
      expect(output.status).toBe(ExecutionStatus.Finished);
    } finally {
      await app.close();
    }
    const [record] = await keptRecordsOf("wider.db");

    expectClear(JSON.stringify(record));
    const input = { text: "charge 10 USD", cardNumber: "<card-number>", orderId: "42" };
    expect(record?.a2aCalls?.[0]).toMatchObject({ input, output: { pin: "<pin>" } });
  });

  it("the card at a random depth of the input, among random fields: in no part of the history, the export or an operator's read", async () => {
    const placed = placedSecretOf("cardNumber", CARD, { text: "hi", cardNumber: "x" });
    const app = await started("placed.db");
    const tenantId = "default";
    try {
      await fc.assert(
        fc.asyncProperty(placed, async (fields) => {
          // the declared fields as the contract wants them: the call is made
          extra.fields = { ...fields, text: "charge 10 USD", cardNumber: CARD };
          const { executionId } = await execute(app, SealedStart, { text: "charge 10 USD" });
          const calls = await app.outboundCallsOf({ tenantId, rootExecutionId: executionId });
          expect(calls).not.toEqual([]);
          expectClear(JSON.stringify(calls));
        }),
        { numRuns: 15 },
      );
    } finally {
      await app.close();
    }
    const records = await keptRecordsOf("placed.db");
    expect(records.length).toBeGreaterThanOrEqual(15);
    // the random fields were in what is kept, not only the card at the top
    expect(records.some((record) => JSON.stringify(record.a2aCalls).includes("x_"))).toBe(true);
    for (const record of records) {
      expect(record.a2aCalls).not.toEqual([]);
      expectClear(JSON.stringify(record));
    }
  });
});
