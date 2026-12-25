/**
 * #1843 — a step run once more only for its undo reaches nothing outside: a call of the application, a decision model, an
 * embedding, an MCP server, an A2A agent, a file for the caller and a message through a channel are each refused before anything leaves, also when the step swallows the refusal. What it spends is
 * still the execution's.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { A2AAgent, A2AClient } from "../../src/a2a/index.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Application,
  BudgetScope,
  Channel,
  ChannelOutcome,
  CostLedgerRepository,
  Decision,
  DecisionModel,
  Embeddings,
  Files,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  SpendRecorder,
  ToolApproval,
  Ttl,
  type ChannelAsk,
} from "../../src/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { guarded } from "../../src/app/effect-guard.js";
import { InjectionToken } from "../../src/components/injection.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { days, hours, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";
import { OllamaEmbeddingsProvider } from "../models/embeddings/embeddings.fixture.js";
import { base, Book, orderWorkflow, resetOrder } from "./fixtures/cancelled-call.workflow.js";

class NoteDto {
  @Text({ prompt: "a note" })
  text!: string;
}

const noteTools = { read_note: { input: WorkflowStartTextDto, output: NoteDto } };

@McpServer({
  ...{ name: "shop-notes", transport: McpTransport.Http, url: "https://notes.example/mcp" },
  ...{ tools: noteTools, toolEffects: { read_note: "reads" } },
})
class NotesServer extends McpServerClient<typeof noteTools> {}

const peerRequests: string[] = [];

@A2AAgent({
  ...{ name: "shop-peer", url: "https://peer.example", costPerCall: usd(0) },
  ...{ effect: "reads", input: WorkflowStartTextDto, output: NoteDto },
})
class PeerAgent extends A2AClient<WorkflowStartTextDto, NoteDto> {
  constructor() {
    super({
      fetcher: (url) => {
        peerRequests.push(url instanceof Request ? url.url : String(url));
        return Promise.reject(new Error("no such peer"));
      },
    });
  }
}

@ToolApproval({
  ...{ name: "shop-approval", description: "Approves", respondent: PauseRespondent.Owner },
  timeout: days(1),
})
class ShopApproval {}

const messages: string[] = [];

@Channel({ name: "shop-channel", target: ShopApproval, ttl: days(1) })
class ShopChannel {
  send(ask: ChannelAsk<ShopApproval>): Promise<ChannelOutcome<ShopApproval>> {
    messages.push(ask.pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

interface Shop {
  readonly embeddings: Embeddings;
  readonly files: Files;
  readonly channel: ShopChannel;
  readonly decisions: DecisionModel;
  readonly notes: NotesServer;
  readonly peer: PeerAgent;
  readonly spend: SpendRecorder;
}

const shop: { runs: number; refunds: number; again: (parts: Shop) => unknown } = {
  runs: 0,
  refunds: 0,
  again: () => undefined,
};

@Action({ ...base, name: "shop-refund-action", description: "Refunds" })
class ShopRefund {
  execute(): Promise<void> {
    shop.refunds += 1;
    return Promise.resolve();
  }
}

@Action({
  ...{ ...base, name: "shop-charge-action", description: "Pays", compensateWith: ShopRefund },
  deps: [
    Idempotency,
    DecisionModel,
    NotesServer,
    PeerAgent,
    SpendRecorder,
    Embeddings,
    Files,
    ShopChannel,
  ],
})
class ShopCharge implements Shop {
  constructor(
    private readonly idempotency: Idempotency,
    readonly decisions: DecisionModel,
    readonly notes: NotesServer,
    readonly peer: PeerAgent,
    readonly spend: SpendRecorder,
    readonly embeddings: Embeddings,
    readonly files: Files,
    readonly channel: ShopChannel,
  ) {}

  async execute(): Promise<void> {
    shop.runs += 1;
    if (shop.runs > 1) await shop.again(this);
    await this.idempotency.sendOnce({
      ...{ name: "charge", target: "bank", request: { order: 42 } },
      ...{ timeout: seconds(5), ttl: Ttl.Forever },
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Reconciliation.unknown("the bank cannot say"),
      ),
      send: (): Promise<{ id: string }> => Promise.reject(new Error("socket hang up")),
    });
  }
}

const order = orderWorkflow("shop", Book, ShopCharge);

@Application({
  name: "shop-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [order.workflow],
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger, OllamaEmbeddingsProvider],
  channels: [ShopChannel],
  retention: { executionRecords: hours(24) },
})
class ShopApplication {}

const test = testWith(ShopApplication);
const TENANT = { tenantId: "default" };

beforeEach(() => {
  resetOrder();
  peerRequests.length = 0;
  messages.length = 0;
  Object.assign(shop, { runs: 0, refunds: 0, again: () => undefined });
});

/** Cancelled over its payment in doubt, which is then found carried out. */
async function cancelledThenPaid(app: TestApp, clock: VirtualClock) {
  const { executionId } = await execute(
    app,
    order.start,
    { text: "order 42" },
    { threadId: "t-order" },
  );
  await app.cancel("t-order");
  await clock.advance(seconds(6));
  const [call] = (await app.pendingOutboundCallsOf(TENANT)).calls;
  await app.settleOutboundCall({
    ...{ id: String(call?.idempotencyKey), outcome: "executed", result: { id: "ch-1" } },
    ...{ actor: { id: "ada" }, reason: "looked in the bank's books" },
  });
  for (let sweep = 0; sweep < 3; sweep += 1) await clock.advance(SWEEP_EVERY);
  return executionId;
}

describe("#1843: a step run for its undo reaches nothing outside", () => {
  type Again = (parts: Shop, app: TestApp) => Promise<unknown>;
  const calls: readonly (readonly [string, Again])[] = [
    ["app.execute", (_, app) => execute(app, order.start, { text: "another order" })],
    ["app.enqueue", (_, app) => app.enqueue(order.start, { text: "another order" } as never)],
    [
      "a decision model",
      ({ decisions }) =>
        decisions.decide({ state: "x", questions: { fine: Decision.boolean("Is it fine?") } }),
    ],
    ["an MCP server", ({ notes }) => notes.call("read_note", { text: "1" })],
    ["an A2A agent", ({ peer }) => peer.execute({ text: "hello" })],
    ["an embedding", ({ embeddings }) => embeddings.embedQuery("nomic-embed-text", "order 42")],
    [
      "a file for the caller",
      ({ files }) => files.save({ bytes: new Uint8Array([1]), mediaType: "text/plain" }),
    ],
    [
      "a message through a channel",
      ({ channel }) =>
        channel.send({ pauseId: "p-1", input: { text: "42" }, assignees: [], trail: [] } as never),
    ],
    [
      "a message through a channel behind a port with a statement",
      () => {
        const port = new InjectionToken<ShopChannel>("shop-channel-port", {
          effect: "writes-external",
        });
        const behind = guarded(new ShopChannel(), port, {
          effect: "writes-external",
          label: "ChannelPort",
        });
        return behind.send({
          pauseId: "p-1",
          input: { text: "42" },
          assignees: [],
          trail: [],
        } as never);
      },
    ],
  ];

  for (const [what, call] of calls)
    test(`${what} is refused, also when the step swallows it`, async ({ app, clock, mockMcp }) => {
      const read = vi.fn(() => Promise.resolve({ text: "a note" }));
      mockMcp(NotesServer).thenReturn({ read_note: read });
      const refusals: unknown[] = [];
      shop.again = async (parts) => {
        try {
          await call(parts, app);
        } catch (error) {
          refusals.push(error);
        }
      };

      const executionId = await cancelledThenPaid(app, clock);

      expect(refusals).toMatchObject([{ code: "execution.cancelled.fenced" }]);
      expect(shop).toMatchObject({ runs: 2, refunds: 0 });
      expect(read).not.toHaveBeenCalled();
      expect(peerRequests).toEqual([]);
      expect(messages).toEqual([]);
      expect((await app.listHeld(TENANT)).items).toMatchObject([
        { executionId, unknownEffects: [{ name: "charge", needsUndoByHand: true }] },
      ]);
    });

  test("what it spends is in the budgets' ledger, once", async ({ app, clock }) => {
    shop.again = ({ spend }) => {
      spend.record({ service: "bank", cost: usd(0.25) });
    };

    await cancelledThenPaid(app, clock);

    expect(shop).toMatchObject({ runs: 2, refunds: 1 });
    const { spent } = await app.resolve(CostLedgerRepository).findUsageByCounter({
      ...{ budget: "test-tenant-daily-budget", scope: BudgetScope.Tenant },
      ...{ key: "default", period: "2026-01-05" },
    });
    expect(spent).toBe(0.25);
    expect((await app.listHeld(TENANT)).items).toEqual([]);
  });
});
