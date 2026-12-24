/**
 * #1552 AC2 end to end: a real application on SQLite whose execution is held (its checkpoint no key opens) is told
 * about through its `@Channel({ target: HoldEscalationNotice })` by the hold policy's look of the pause timers — the
 * `initial` notice at once, the `escalated` one four hours later, each once — with ids, the reason and the advice,
 * never a value of the run. The tree stays held: an unreadable checkpoint is never lifted nor cancelled by default.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { Application } from "../../src/application/application.js";
import {
  Channel,
  ChannelOutcome,
  HoldEscalationNotice,
  HoldEscalationStage,
  type ChannelAsk,
} from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { ChatAppChannel } from "../channels/approval.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { requestText, tokensIn } from "../pii/boundary.helpers.js";
import { ContactPiiPolicy } from "../pii/pii.fixture.js";
import {
  approvedRecipients,
  MailerAgent,
  MailStart,
  MailWorkflow,
  SendApprovedEmail,
} from "../pii/tokens.fixture.js";
import { DatabaseSync } from "node:sqlite";
import { ExecutionLeaseRepository } from "../../src/index.js";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";

const KEY = "HOLD_POLICY_APP_PII_SECRET";

/** What the operators' pager was told. */
const paged: ChannelAsk<typeof HoldEscalationNotice>[] = [];

@Channel({ name: "hold-policy-pager-channel", target: HoldEscalationNotice, ttl: days(1) })
class PagerChannel {
  send(
    ask: ChannelAsk<typeof HoldEscalationNotice>,
  ): Promise<ChannelOutcome<typeof HoldEscalationNotice>> {
    paged.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Application({
  name: "hold-policy-mail-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ keyed: false, pii: { secret: KEY, previous: `${KEY}_PREVIOUS` } }),
  workflows: [MailWorkflow],
  piiPolicies: [ContactPiiPolicy],
  channels: [ChatAppChannel, PagerChannel],
  budgets: TEST_BUDGETS,
  holdPolicy: { escalation: { channel: PagerChannel, assignees: ["ops"] } },
})
class HoldPolicyMailApplication {}

const file = sqliteFilePerTest();
const test = testWith(HoldPolicyMailApplication, { storage: "listed" });

beforeEach(() => {
  vi.stubEnv(KEY, "key-one");
  paged.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  approvedRecipients.length = 0;
});

/** The key is lost: every sealed value of the root's checkpoints no longer opens. */
function loseTheKeyOf(rootExecutionId: string): void {
  const database = new DatabaseSync(file.path);
  try {
    for (const [table, column] of [
      ["checkpoints", "checkpoint"],
      ["checkpoint_writes", "value"],
    ] as const)
      database
        .prepare(
          `UPDATE ${table} SET ${column} = CAST(replace(CAST(${column} AS TEXT), '"d":"', '"d":"AAAA') AS BLOB) WHERE root_id = ?`,
        )
        .run(rootExecutionId);
  } finally {
    database.close();
  }
}

describe("#1552 AC2: a held execution is told about through the escalation channel", () => {
  test("the initial notice at once, the escalated one after 4 hours, each once; the tree stays held", async ({
    app,
    mockModel,
    recoverApp,
    clock,
  }) => {
    const script = mockModel(MailerAgent);
    script.respondWith((request) => {
      const [token] = tokensIn(requestText(request), "email");
      return script.requests.length === 1
        ? callTool(SendApprovedEmail, { to: token ?? "", body: "hi" })
        : replyWith("done");
    });
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    loseTheKeyOf(paused.executionId);
    const restarted = await recoverApp();
    const held = await restarted.resume(answerOf(paused, { approved: true }));
    expect(held).toMatchObject({ isHeld: true, holdReason: HoldReason.CheckpointUnreadable });

    await vi.waitFor(async () => {
      await clock.advance(seconds(5));
      expect(paged).toHaveLength(1);
    });
    await clock.advance(seconds(30));
    expect(paged).toHaveLength(1);
    const [initial] = paged;
    expect(initial).toMatchObject({
      pauseId: `hold-notice:${paused.executionId}:epoch-1:initial`,
      assignees: ["ops"],
      input: {
        executionId: paused.executionId,
        threadId: paused.threadId,
        tenantId: "default",
        workflow: "mail-workflow",
        reason: HoldReason.CheckpointUnreadable,
        holdEpoch: 1,
        stage: HoldEscalationStage.Initial,
        recommendedCommand: expect.stringContaining(
          "agboss holds lift --reason checkpoint-unreadable --dry-run",
        ) as string,
      },
    });
    expect(JSON.stringify(initial)).not.toContain("dana@acme.com");

    await clock.advance(hours(4));
    await vi.waitFor(async () => {
      await clock.advance(seconds(5));
      expect(paged).toHaveLength(2);
    });
    expect(paged[1]?.input).toMatchObject({ stage: HoldEscalationStage.Escalated });
    const [still] = (await restarted.listHeld()).items;
    expect(still).toMatchObject({
      executionId: paused.executionId,
      reason: HoldReason.CheckpointUnreadable,
    });
    expect(approvedRecipients).toEqual([]);
  });
});

describe("#1552: a cancel of a held tree is bound to the hold it selected, in the lease store", () => {
  test("app.cancelHeld of a tree lifted and held again between its selection and its mark cancels nothing; an unmoved hold is cancelled", async ({
    app,
    mockModel,
  }) => {
    mockModel(MailerAgent).respondWith(() => callTool(SendApprovedEmail, { to: "x", body: "hi" }));
    const paused = await execute(app, MailStart, { text: "mail dana@acme.com" });
    const leases = app.resolve(ExecutionLeaseRepository);
    const tree = { tenantId: "default", rootExecutionId: paused.executionId };
    await leases.raiseFrameworkHold(tree, { reason: HoldReason.RestoredValueInvalid });
    // the window: right before the cancel's mark, an operator's lift lands and a later pass holds the tree again
    const mark = leases.requestCancel.bind(leases);
    const spy = vi.spyOn(leases, "requestCancel").mockImplementationOnce(async (...args) => {
      await leases.latchHoldLift(tree);
      await leases.clearFrameworkHold(tree);
      await leases.raiseFrameworkHold(tree, { reason: HoldReason.RestoredValueInvalid });
      return mark(...args);
    });

    const moved = await app.cancelHeld({
      executionId: paused.executionId,
      operatorReason: "stuck",
    });

    expect(moved.items.map((one) => one.outcome)).toEqual([HeldChangeOutcome.Gone]);
    expect(spy.mock.calls[0]?.[2]).toEqual({ expectedHoldEpoch: 1 });
    expect(await leases.isCancelRequested(tree)).toBe(false);
    expect((await leases.pauseOf(tree)).hold).toMatchObject({ holdEpoch: 2 });
    const history = await app.getStatusHistory(paused.threadId);
    expect(history.map((row) => row.toStatus)).not.toContain("cancelling");

    const cancelled = await app.cancelHeld({
      executionId: paused.executionId,
      operatorReason: "stuck",
    });

    expect(cancelled.items.map((one) => one.outcome)).toEqual([HeldChangeOutcome.Cancelled]);
    expect(await leases.isCancelRequested(tree)).toBe(true);
    expect(approvedRecipients).toEqual([]);
  });
});
