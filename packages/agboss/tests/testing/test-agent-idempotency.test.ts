/**
 * #995: an idempotent tool of an agent no workflow names runs `Idempotency.runOnce` and `sendOnce`
 * under `testAgent` as it does under a unit runner or in production — the call's frame holds a
 * lease (one per call), so a second identical call replays its stored result and sends nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Agent, Idempotency, Injectable, OutboundRecovery, Tool, inline } from "../../src/index.js";
import { Port } from "../../src/components/port.js";
import { Text } from "../../src/dto/index.js";
import { hours, seconds } from "../../src/units/index.js";
import { callTool, replyWith, testAgent, type AgentRunner } from "../../src/testing/index.js";
import { ToolCallStatus } from "../../src/flow/runtime/tool-calls.js";

class OrderInputDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}

class OrderOutputDto {
  @Text()
  done!: string;
}

@Port({ effect: "writes-db" })
abstract class OnceLedgerPort {
  abstract write(id: string): string;
}

@Port({ effect: "writes-external" })
abstract class OnceMailPort {
  abstract send(id: string): string;
}

const written: string[] = [];
const sent: string[] = [];

@Injectable({ effect: "writes-db", injectAs: [OnceLedgerPort] })
class OnceLedger implements OnceLedgerPort {
  write(id: string): string {
    written.push(id);
    return `written ${id}`;
  }
}

@Injectable({ effect: "writes-external", injectAs: [OnceMailPort] })
class OnceMail implements OnceMailPort {
  send(id: string): string {
    sent.push(id);
    return `sent ${id}`;
  }
}

@Tool({
  name: "ledger-tool",
  description: "Writes the order once",
  input: OrderInputDto,
  output: OrderOutputDto,
  effect: "idempotent",
  deps: [Idempotency, OnceLedgerPort],
})
class LedgerTool {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly ledger: OnceLedgerPort,
  ) {}

  async execute({ orderId }: OrderInputDto): Promise<OrderOutputDto> {
    const outcome = await this.idempotency.runOnce({
      name: "ledger",
      key: orderId,
      withoutFingerprint: true,
      ttl: hours(1),
      execute: () => this.ledger.write(orderId),
    });
    return { done: outcome.result };
  }
}

@Tool({
  name: "mail-once-tool",
  description: "Sends the order's mail once",
  input: OrderInputDto,
  output: OrderOutputDto,
  effect: "idempotent",
  deps: [Idempotency, OnceMailPort],
})
class MailOnceTool {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly mail: OnceMailPort,
  ) {}

  async execute({ orderId }: OrderInputDto): Promise<OrderOutputDto> {
    const outcome = await this.idempotency.sendOnce({
      name: "mail",
      key: orderId,
      target: "mail",
      operation: "send",
      request: { orderId },
      timeout: seconds(5),
      ttl: hours(1),
      send: () => ({ done: this.mail.send(orderId) }),
      recovery: OutboundRecovery.replayWithin(hours(1)),
    });
    return outcome.result;
  }
}

@Agent({
  name: "once-agent",
  description: "Writes and mails an order",
  prompt: inline("Do the order."),
  model: "test/desk",
  tools: [LedgerTool, MailOnceTool],
  executionLimits: { maxRetries: 1 },
})
class OnceAgent {}

let agent: AgentRunner | undefined;

afterEach(async () => {
  await agent?.close();
  agent = undefined;
  written.length = 0;
  sent.length = 0;
});

describe("#995: Idempotency under testAgent", () => {
  it("runOnce runs in the tool, and a second identical call replays its result", async () => {
    agent = await testAgent(OnceAgent, { components: [OnceLedger, OnceMail] });
    agent
      .mockModel()
      .thenReturn(
        callTool(LedgerTool, { orderId: "o-1" }),
        callTool(LedgerTool, { orderId: "o-1" }),
        replyWith("done"),
      );

    const run = await agent.run("write it twice");

    expect(run.toolCalls.map((call) => call.status)).toEqual([
      ToolCallStatus.Succeeded,
      ToolCallStatus.Succeeded,
    ]);
    expect(written).toEqual(["o-1"]);
  });

  it("sendOnce sends once, and a second identical call replays, not re-sends", async () => {
    agent = await testAgent(OnceAgent, { components: [OnceLedger, OnceMail] });
    agent
      .mockModel()
      .thenReturn(
        callTool(MailOnceTool, { orderId: "o-2" }),
        callTool(MailOnceTool, { orderId: "o-2" }),
        replyWith("done"),
      );

    const run = await agent.run("mail it twice");

    expect(run.toolCalls.map((call) => call.status)).toEqual([
      ToolCallStatus.Succeeded,
      ToolCallStatus.Succeeded,
    ]);
    expect(sent).toEqual(["o-2"]);
  });
});
