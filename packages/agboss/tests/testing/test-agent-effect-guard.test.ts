/**
 * #995 / #1459 C: the run-time effect guard on `testAgent`'s own path — an `idempotent` tool of an
 * agent no workflow names is held to the statement of each port it injects, whether the service
 * behind the port is the real one or one `mockService` replaced: a write outside `runOnce` /
 * `sendOnce` fails the call before the service runs, a read in the tool's own body passes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Agent, Idempotency, Injectable, Tool, inline } from "../../src/index.js";
import { Port } from "../../src/components/port.js";
import { Text } from "../../src/dto/index.js";
import { callTool, replyWith, testAgent, type AgentRunner } from "../../src/testing/index.js";
import { ToolCallStatus } from "../../src/flow/runtime/tool-calls.js";

class MailInputDto {
  @Text({ prompt: "what to do: find or send" })
  action!: string;
}

class MailOutputDto {
  @Text()
  done!: string;
}

@Port({ effect: "reads" })
abstract class GuardLookupPort {
  abstract find(id: string): string;
}

@Port({ effect: "writes-external" })
abstract class GuardMailPort {
  abstract send(id: string): string;
}

@Injectable({ effect: "writes-external", injectAs: [GuardLookupPort, GuardMailPort] })
class GuardMailDesk implements GuardLookupPort, GuardMailPort {
  find(id: string): string {
    return `real find ${id}`;
  }

  send(id: string): string {
    return `real send ${id}`;
  }
}

@Tool({
  name: "mail-tool",
  description: "Finds or sends mail by the port, in its own body",
  input: MailInputDto,
  output: MailOutputDto,
  effect: "idempotent",
  deps: [Idempotency, GuardLookupPort, GuardMailPort],
})
class MailTool {
  constructor(
    protected readonly idempotency: Idempotency,
    private readonly lookup: GuardLookupPort,
    private readonly mail: GuardMailPort,
  ) {}

  execute({ action }: MailInputDto): MailOutputDto {
    return { done: action === "find" ? this.lookup.find("1") : this.mail.send("1") };
  }
}

@Agent({
  name: "mail-guard-agent",
  description: "Calls the mail tool",
  prompt: inline("Do the mail."),
  model: "test/desk",
  tools: [MailTool],
  executionLimits: { maxRetries: 1 },
})
class MailGuardAgent {}

let agent: AgentRunner | undefined;

afterEach(async () => {
  await agent?.close();
  agent = undefined;
});

describe("#1459 C: the per-port effect guard through testAgent", () => {
  it("a send in the tool's own body fails the call before the mocked service runs, naming the port", async () => {
    agent = await testAgent(MailGuardAgent, { components: [GuardMailDesk] });
    const desk = agent.mockService(GuardMailDesk);
    agent.mockModel().thenReturn(callTool(MailTool, { action: "send" }), replyWith("gave up"));

    const run = await agent.run("send it");

    const [call] = run.toolCalls;
    expect(call?.status).toBe(ToolCallStatus.Failed);
    expect(call?.error?.message).toMatch(
      /mail-tool called GuardMailPort of GuardMailDesk \(writes-external\) in its own body/,
    );
    expect(desk.send.mock.calls).toEqual([]);
  });

  it("a read in the tool's own body passes on the mocked service", async () => {
    agent = await testAgent(MailGuardAgent, { components: [GuardMailDesk] });
    const desk = agent.mockService(GuardMailDesk);
    desk.find.mockReturnValue("mocked find");
    agent.mockModel().thenReturn(callTool(MailTool, { action: "find" }), replyWith("found"));

    const run = await agent.run("find it");

    expect(run.toolCalls.map((call) => call.status)).toEqual([ToolCallStatus.Succeeded]);
    expect(desk.find.mock.calls).toEqual([["1"]]);
  });
});
