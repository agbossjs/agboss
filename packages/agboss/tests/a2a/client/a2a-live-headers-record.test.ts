/**
 * #1619: what an execution keeps of an A2A call that a 401 made two requests of — one call, one intent, one charge —,
 * even when the peer did the work and then answered 401.
 */
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Action,
  Application,
  bearer,
  configureSecrets,
  defineEnv,
  ExecutionStatus,
  HoldReason,
  secret,
  SqliteCostLedgerRepository,
  SqliteExecutionHistoryRepository,
  SqliteExecutionLeaseRepository,
  SqliteOutboundCallRepository,
  StoreClock,
  StoreTimeSource,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { A2AAgent, A2AClient, A2AMesh } from "../../../src/a2a/index.js";
import { applicationOf } from "../../../src/application/assemble.js";
import { buildApplication } from "../../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../../src/application/idempotency-key.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { A2ACallOperation, A2ACallStatus } from "../../../src/flow/runtime/a2a-calls.js";
import { SWEEP_EVERY } from "../../../src/infrastructure/recovery.js";
import { historyRecordsOf, openExecutionHistory } from "../../../src/internal.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { days, hours, minutes, seconds, usd } from "../../../src/units/index.js";
import { TestStore } from "../../environments/support/rotating.js";
import { meshEnvOf, meshKeyPair, meshOf } from "../fixtures/mesh-keys.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AGENT_URL, scripts, SdkAgent } from "./support/sdk-agent.js";

const peerEnv = defineEnv({ key: secret("PAYMENTS_PEER_KEY") });

class PaidDto {
  @Text()
  text!: string;
}

/** An application whose one action pays through the peer, its credential in a store that holds `k1`. */
function payingOf(store: TestStore, fetcher: typeof fetch, isDeclared: boolean) {
  @A2AAgent({
    name: "payments-agent",
    url: AGENT_URL,
    headers: { authorization: bearer(peerEnv.key) },
    input: WorkflowStartTextDto,
    output: PaidDto,
    costPerCall: usd(2),
    ...(isDeclared
      ? { target: { application: "payments-application" }, mesh: A2AMesh.IfSupported }
      : {}),
  })
  class PaymentsAgent extends A2AClient<WorkflowStartTextDto, PaidDto> {
    constructor() {
      super({ fetcher });
    }
  }

  @Action({
    timeout: seconds(30),
    name: "pay-action",
    description: "Pays through the peer",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { message: WorkflowStartTextDto },
    output: PaidDto,
    deps: [PaymentsAgent],
  })
  class PayAction {
    constructor(private readonly peer: PaymentsAgent) {}

    execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<PaidDto> {
      return this.peer.execute({ text: message.text });
    }
  }

  @WorkflowStart({
    name: "pay-workflow-start",
    description: "What to pay",
    input: WorkflowStartTextDto,
  })
  class PayStart {}

  @WorkflowFinish({ name: "pay-workflow-finish", description: "Paid", output: PaidDto })
  class PayFinish {}

  @Workflow({
    name: "pay-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(PayStart).toAction(PayAction).toFinish(PayFinish)],
  })
  class PayWorkflow {}

  @Application({
    name: "pay-application",
    version: "1.0.0",
    storage: sqliteTestStorage({
      only: [
        SqliteExecutionHistoryRepository,
        SqliteExecutionLeaseRepository,
        SqliteOutboundCallRepository,
        SqliteCostLedgerRepository,
      ],
    }),
    workflows: [PayWorkflow],
    mesh: meshOf("payments-application"),
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
    secrets: [configureSecrets(peerEnv, store.provider, { key: "prod/peer-key" })],
  })
  class PayApplication {}

  return { PayApplication, PayStart };
}

/** Opens the paying application, on a virtual clock when the test needs to settle a hold. */
async function openPayingApp(
  PayApplication: ReturnType<typeof payingOf>["PayApplication"],
  processEnv: Record<string, string>,
  clock: VirtualClock | undefined,
) {
  const options = { processEnv, handleSignals: false, cloudSecrets: true };
  if (clock === undefined) return createTestAppWith(PayApplication, options);
  const assembled = await applicationOf(PayApplication, {
    withoutIdempotencyKeys: true,
    ...options,
  });
  const built = await buildApplication(assembled, options, {
    registersBuild: true,
    idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
    piiTestKey: TEST_PSEUDONYM_KEY,
    clock,
    storeClock: new StoreClock(StoreTimeSource.Test, clock),
  });
  return built.app;
}

/** Runs `work` to completion while advancing `clock` by 1s ticks for retry backoffs. */
async function runOnClock<T>(clock: VirtualClock | undefined, work: Promise<T>): Promise<T> {
  if (clock === undefined) return work;
  const state = { done: false };
  void work.then(() => {
    state.done = true;
  });
  while (!state.done) await clock.advance(seconds(1));
  return work;
}

/** Settles the held call as not executed, lifts the hold, and sweeps until the tree ends. */
async function settleAndLift(app: Awaited<ReturnType<typeof openPayingApp>>, clock: VirtualClock) {
  const heldItem = (await app.listHeld({ tenantId: "acme" })).items[0];
  const callId = heldItem?.unknownEffects?.[0]?.callId;
  if (heldItem === undefined || callId === undefined) return heldItem;
  await clock.advance(minutes(3));
  await app.settleOutboundCall({
    tenantId: "acme",
    id: callId,
    outcome: "not-executed",
    actor: { id: "ada" },
    reason: "the peer confirmed nothing ran",
  });
  await app.liftHold({
    tenantId: "acme",
    executionId: heldItem.executionId,
    actor: { id: "ada" },
    operatorReason: "the call was settled",
  });
  for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
  return heldItem;
}

/** What one paid execution left: the requests, the runs of the peer's work, the kept record, intents and spend. */
async function paid(
  accepts: (authorization: string | null) => boolean,
  isDeclared = true,
  settleUnknown = false,
) {
  const store = new TestStore("k1");
  let runs = 0;
  const complete = scripts.completeWith({ data: { text: "paid" } });
  const peer = new SdkAgent({
    script: (context, bus, agent) => {
      runs += 1;
      return complete(context, bus, agent);
    },
    // the peer deduplicates by messageId, as an AGBoss one does
    agboss: { idempotencyRetention: hours(24) },
  });
  // the work first, then the refusal: a server that checks the credential too late
  const fetcher: typeof fetch = async (input, init) => {
    const answer = await peer.fetcher(input, init);
    const isSend = init?.method === "POST";
    const authorization = new Headers(init?.headers).get("authorization");
    return !isSend || accepts(authorization) ? answer : new Response("denied", { status: 401 });
  };
  const { PayApplication, PayStart } = payingOf(store, fetcher, isDeclared);
  const path = join(mkdtempSync(join(tmpdir(), "agboss-live-headers-")), "pay.db");
  const processEnv = {
    ...meshEnvOf(meshKeyPair(), meshKeyPair()),
    AGBOSS_SQLITE_TEST_PATH: path,
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "live-headers-test-idempotency-secret-0123456789",
  };
  const clock = settleUnknown ? new VirtualClock() : undefined;
  const app = await openPayingApp(PayApplication, processEnv, clock);
  store.value = "k2";
  let status: ExecutionStatus | undefined;
  let heldItem: Awaited<ReturnType<typeof app.listHeld>>["items"][number] | undefined;
  try {
    const tenant = { tenantId: "acme" };
    const output = await runOnClock(
      clock,
      execute(app, PayStart, { text: "invoice 7" }, { tenant }).catch(() => undefined),
    );
    status = output?.status;
    if (clock !== undefined && output !== undefined) {
      heldItem = await settleAndLift(app, clock);
    }
  } finally {
    await app.close();
  }
  const opened = await openExecutionHistory(PayApplication, {
    processEnv: { ...processEnv, PAYMENTS_PEER_KEY: "unused" },
  });
  const kept: ExecutionHistoryRecord[] = [];
  try {
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "acme" };
    for await (const record of historyRecordsOf(opened.history, reading)) kept.push(record);
  } finally {
    await opened.close();
  }
  const db = new DatabaseSync(path);
  const intents = db.prepare("SELECT status, record FROM outbound_calls").all();
  const spent = db.prepare("SELECT DISTINCT spent_usd FROM cost_ledger").all();
  db.close();
  const sends = peer.received.filter((one) => one.method === "SendMessage");
  return {
    status,
    heldItem,
    runs,
    sends,
    kept,
    intents,
    spent,
    text: JSON.stringify([kept, intents]),
  };
}

describe("#1619: a call sent twice for a 401 is one call", () => {
  it("the peer did the work and then answered 401: the same message again, one run, one record, one intent, one price", async () => {
    const { status, runs, sends, kept, intents, spent, text } = await paid(
      (authorization) => authorization === "Bearer k2",
    );

    expect(status).toBe(ExecutionStatus.Finished);
    expect(sends.map((one) => one.headers.authorization)).toEqual(["Bearer k1", "Bearer k2"]);
    expect(sends[0]?.messageId).toBeDefined();
    expect(sends[1]?.messageId).toBe(sends[0]?.messageId);
    expect(runs).toBe(1);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.a2aCalls?.map((call) => [call.operation, call.status])).toEqual([
      [A2ACallOperation.Execute, A2ACallStatus.Succeeded],
    ]);
    expect(intents).toHaveLength(1);
    expect(spent).toEqual([{ spent_usd: 2 }]);
    expect(text).not.toMatch(/Bearer|"k1"|"k2"/);
  });

  it("an agent whose card alone says that it deduplicates: the message goes out once, its outcome unknown", async () => {
    const { status, runs, sends, intents } = await paid(
      (authorization) => authorization === "Bearer k2",
      false,
    );

    expect(status).not.toBe(ExecutionStatus.Finished);
    expect(sends.map((one) => one.headers.authorization)).toEqual(["Bearer k1"]);
    expect(runs).toBe(1);
    expect(intents).toEqual([expect.objectContaining({ status: "pending" })]);
  });

  it("a peer that works and answers 401 to every credential: one message and one run however often it is sent, its outcome unknown", async () => {
    const { heldItem, runs, sends, kept, intents } = await paid(() => false, true, true);

    // three attempts, the first of them made again with the renewed token
    expect(sends).toHaveLength(4);
    expect(new Set(sends.map((one) => one.messageId)).size).toBe(1);
    expect(runs).toBe(1);
    // by #1843 the tree is held naming the call; once settled as not executed and lifted, the record tells it as failed
    expect(heldItem?.reason).toBe(HoldReason.EffectOutcomeUnknown);
    expect(heldItem?.unknownEffects).toEqual([
      expect.objectContaining({
        name: "a2a.payments-agent",
        callId: expect.any(String),
      }),
    ]);
    expect(intents).toHaveLength(1);
    const calls = kept.flatMap((record) => record.a2aCalls ?? []);
    expect(calls.map((call) => call.status)).toEqual([A2ACallStatus.Failed]);
  });
});
