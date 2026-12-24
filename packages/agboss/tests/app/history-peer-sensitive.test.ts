/**
 * review-014 B2 — an A2A peer's contract DTOs are masked in the kept history like the workflow's own: an action calls
 * an `@A2AAgent` whose input and output DTOs no node of the flow declares, each with a `sensitive` field; the history
 * record's `a2aCalls[0]` keeps the placeholder, never the value, in its input and its output.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Action,
  Application,
  InjectionToken,
  ExecutionStatus,
  PiiAction,
  SqliteExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  provide,
  type Tracked,
} from "../../src/index.js";
import { historyRecordsOf, openExecutionHistory } from "../../src/internal.js";
import type { ExecutionHistoryRecord } from "../../src/stores/index.js";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import type { Class } from "../../src/components/injection.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { days, hours, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AGENT_URL, SdkAgent, scripts } from "../a2a/client/support/sdk-agent.js";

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

const agent = new SdkAgent({
  script: scripts.completeWith({ data: { text: "charged", pin: PIN } }),
});

/** The application; `bound`: its action reaches the peer through a token (`provide(TOKEN, Peer)`), not its class. */
function peerApplicationOf(bound: boolean): { readonly App: Class; readonly Start: Class } {
  @A2AAgent({
    name: "charge-desk-agent",
    url: AGENT_URL,
    input: ChargeAskDto,
    output: ChargeReplyDto,
    costPerCall: usd(0),
  })
  class ChargeDeskAgent extends A2AClient<ChargeAskDto, ChargeReplyDto> {
    constructor() {
      super({ fetcher: (input, init) => agent.fetcher(input, init) });
    }
  }

  const PEER = new InjectionToken<ChargeDeskAgent>("charge-desk");

  @Action({
    timeout: seconds(30),
    name: "peer-charge-action",
    description: "Charges through the peer",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { message: WorkflowStartTextDto },
    deps: [bound ? PEER : ChargeDeskAgent],
  })
  class PeerChargeAction {
    constructor(private readonly peer: ChargeDeskAgent) {}

    async execute({ message }: { readonly message: Tracked<WorkflowStartTextDto> }): Promise<void> {
      await this.peer.execute({ text: message.text, cardNumber: CARD }, { key: "charge" });
    }
  }

  @WorkflowStart({
    name: "peer-workflow-start",
    description: "A request",
    input: WorkflowStartTextDto,
  })
  class PeerStart {}

  @WorkflowFinish({
    name: "peer-workflow-finish",
    description: "Done",
    output: WorkflowStartTextDto,
  })
  class PeerFinish {}

  @Workflow({
    name: "peer-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    providers: [bound ? provide(PEER, ChargeDeskAgent) : ChargeDeskAgent],
    flow: [onStart(PeerStart).toAction(PeerChargeAction).toFinish(PeerFinish)],
  })
  class PeerWorkflow {}

  @Application({
    name: "peer-history-application",
    version: "1.0.0",
    storage: sqliteTestStorage({ only: [SqliteExecutionHistoryRepository] }),
    workflows: [PeerWorkflow],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class PeerHistoryApplication {}

  return { App: PeerHistoryApplication, Start: PeerStart };
}

const dir = mkdtempSync(join(tmpdir(), "agboss-peer-history-"));
const envOf = (file: string): NodeJS.ProcessEnv => ({
  AGBOSS_SQLITE_TEST_PATH: join(dir, file),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "peer-history-test-idempotency-secret-0123456789",
});

async function keptRecords(bound: boolean): Promise<ExecutionHistoryRecord[]> {
  const { App, Start } = peerApplicationOf(bound);
  const file = bound ? "bound.db" : "listed.db";
  const app = await createTestAppWith(App, {
    processEnv: envOf(file),
    handleSignals: false,
  });
  try {
    const output = await execute(app, Start, { text: "charge 10 USD" });
    expect(output.status).toBe(ExecutionStatus.Finished);
  } finally {
    await app.close();
  }
  const opened = await openExecutionHistory(App, { processEnv: envOf(file) });
  try {
    const kept: ExecutionHistoryRecord[] = [];
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "default" };
    for await (const record of historyRecordsOf(opened.history, reading)) kept.push(record);
    return kept;
  } finally {
    await opened.close();
  }
}

describe("B2: an A2A peer's sensitive contract fields in the kept history", () => {
  for (const bound of [false, true])
    it(`keeps the placeholder in a2aCalls' input and output, never the value (${bound ? "a peer bound to a token" : "a listed peer"})`, async () => {
      agent.received.length = 0;
      const [record] = await keptRecords(bound);

      expect(agent.received.length).toBeGreaterThan(0);
      const text = JSON.stringify(record?.a2aCalls);
      expect(text).not.toContain(CARD);
      expect(text).not.toContain(PIN);
      expect(record?.a2aCalls?.[0]).toMatchObject({
        input: { text: "charge 10 USD", cardNumber: "<card-number>" },
        output: { text: "charged", pin: "<pin>" },
      });
    });
});
