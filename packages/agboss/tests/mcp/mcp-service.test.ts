import { Window2Memory } from "../helpers/window-memory.js";
import { type BuildApplicationOptions } from "../../src/application/create-app.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { AnyTenantApp as App } from "../../src/app/types.js";
import {
  Agent,
  ExecutionContext,
  Workflow,
  WorkflowSettings,
  type WorkflowDefinition,
  Tool,
  inline,
  Ttl,
} from "../../src/index.js";
import { connectMcp, McpEndpoint, type McpSessionOptions } from "../../src/mcp/index.js";
import { plainApp } from "../helpers/mcp-plain-app.js";
import { Text } from "../../src/dto/index.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { McpStubs, stubbedMcpConnect } from "../../src/testing/mcp-stubs.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import {
  ChatStart,
  NotesServer,
  OrderBook,
  OrderInfo,
  OrderQuery,
  OrderStatus,
  Reply,
  SaveNote,
  DeskApplication,
} from "../testing/fixtures/desk.workflow.js";
import { onStart } from "../helpers/flow.js";
import { ExecutionStatus } from "../../src/app/types.js";

/** A paused workflow as the MCP tool reports it. */
interface PausedReply {
  readonly status: string;
  readonly threadId: string;
  readonly pending: readonly { readonly pauseId?: string }[];
}
import { Application } from "../../src/application/application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { jsonSchemaOf } from "../../src/dto/schema.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";

function offline(book: ScriptBook, stubs = new McpStubs(book)): BuildApplicationOptions {
  return {
    processEnv: {},
    gateway: createScriptedGateway(book),
    connectMcp: stubbedMcpConnect(stubs, new Map(), new Set()),
  };
}

class CallEcho {
  @Text() callId!: string;
}

/** Returns its step's call id: proves an MCP call runs in a frame of its own (#280). */
@Tool({
  name: "echo-call-tool",
  description: "Echoes the call id",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: OrderQuery,
  output: CallEcho,
  deps: [ExecutionContext],
})
class EchoCall {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(): Promise<CallEcho> {
    return Promise.resolve({ callId: String(this.executionContext.step.callId) });
  }
}

class Code {
  @Text({ prompt: "a three-letter code", minLength: 3 })
  code!: string;
}

/** Breaks its own output DTO: the adapter must reject the result. */
@Tool({
  name: "broken-tool",
  description: "Wrong output",
  effect: "read-only",
  input: OrderQuery,
  output: Code,
})
class Broken {
  execute(): Promise<Code> {
    return Promise.resolve({ code: "x" });
  }
}

@Agent({
  name: "clerk-agent",
  prompt: inline("Answer questions about orders and keep notes."),
  description: "Orders and notes",
  model: "test/clerk",
  tools: [OrderStatus, EchoCall, Broken, SaveNote],
})
class Clerk {}

/** A workflow whose tools and start the MCP server exposes. */
@Workflow({
  name: "clerk-desk-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ChatStart).toAgent(Clerk).toFinish(Reply)],
  defaults: {
    models: { maxTokens: 1000, temperature: 0, cache: true },
    router: { model: "typesafe/jev-1.13" },
    tools: { maxToolCalls: 2 },
  },
  memory: Window2Memory,
  providers: [OrderBook],
})
class ClerkDesk implements WorkflowDefinition {
  settings(): WorkflowSettings {
    return WorkflowSettings.builder().build();
  }
}

@Application({
  name: "clerk-desk-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ClerkDesk],
  budgets: TEST_BUDGETS,
})
export class ClerkDeskApplication {}

@McpEndpoint({
  name: "desk-mcp",
  version: "1.0.0",
  tools: [OrderStatus, EchoCall, Broken, ChatStart, Clerk],
})
class DeskMcp {}

const opened: App[] = [];

/** The app behind an MCP server, and an SDK client connected to it in memory. */
async function connected(
  book = new ScriptBook(),
  stubs = new McpStubs(book),
  session: McpSessionOptions = {},
): Promise<Client> {
  const app = await createTestAppWith(ClerkDeskApplication, offline(book, stubs));
  opened.push(app);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connectMcp(plainApp(app), { endpoint: DeskMcp, transport: serverSide, session: session });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>): string => {
  const [first] = result.content as readonly { type: string; text?: string }[];
  return first?.text ?? "";
};

afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});

describe("McpService over an in-memory MCP transport", () => {
  it("lists the exported tools, the workflow start and resume_workflow with their JSON schemas", async () => {
    const client = await connected();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      "order-status-tool",
      "echo-call-tool",
      "broken-tool",
      "chat-workflow-start",
      "resume_workflow",
    ]);
    const orderStatus = tools.find((tool) => tool.name === "order-status-tool");
    expect(orderStatus).toMatchObject({
      description: "The status of an order",
      inputSchema: { ...jsonSchemaOf(OrderQuery), type: "object" },
      outputSchema: { ...jsonSchemaOf(OrderInfo), type: "object" },
    });
    expect(orderStatus?.inputSchema.required).toEqual(["orderId"]);
  });

  it("calls a tool through the tool adapter and returns the validated result", async () => {
    const client = await connected();

    const result = await client.callTool({
      name: "order-status-tool",
      arguments: { orderId: "42" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ status: "order 42 shipped" });
    expect(JSON.parse(textOf(result))).toEqual({ status: "order 42 shipped" });
  });

  it("invalid input and invalid output come back as MCP error results", async () => {
    const client = await connected();

    const badInput = await client.callTool({
      name: "order-status-tool",
      arguments: { orderId: 7 },
    });
    const badOutput = await client.callTool({ name: "broken-tool", arguments: { orderId: "1" } });

    expect(badInput.isError).toBe(true);
    expect(textOf(badInput)).toMatch(/^Tool error: invalid input: orderId/);
    expect(badOutput.isError).toBe(true);
    expect(textOf(badOutput)).toMatch(/^Tool error: invalid output: code/);
  });

  it("the client's _meta.callId is the tool's idempotency key; without it each call gets its own", async () => {
    const client = await connected();
    const call = (meta?: Record<string, unknown>) =>
      client.callTool({
        name: "echo-call-tool",
        arguments: { orderId: "1" },
        ...(meta ? { _meta: meta } : {}),
      });

    const keyed = await call({ callId: "order-1-attempt" });
    const first = await call();
    const second = await call();

    expect(keyed.structuredContent).toEqual({ callId: "order-1-attempt" });
    expect(first.structuredContent).not.toEqual(second.structuredContent);
  });

  it("an unknown tool is a JSON-RPC error", async () => {
    const client = await connected();

    await expect(client.callTool({ name: "nope", arguments: {} })).rejects.toThrow(
      /Tool not found: nope/,
    );
  });

  it("runs the workflow start, pauses, and resume_workflow finishes the same thread", async () => {
    const book = new ScriptBook();
    const stubs = new McpStubs(book);
    stubs.stubOf("notes").thenReturn({ write_file: () => Promise.resolve({ content: "ok" }) });
    book
      .scriptOf("agent:clerk-agent")
      .thenReturn(callTool(SaveNote, { title: "a", text: "b" }), replyWith("Saved."));
    const client = await connected(book, stubs);

    const started = await client.callTool({
      name: "chat-workflow-start",
      arguments: { text: "save a note" },
    });
    const paused = JSON.parse(textOf(started)) as PausedReply;
    const resumed = await client.callTool({
      name: "resume_workflow",
      arguments: {
        pauseId: paused.pending[0]?.pauseId,
        decision: JSON.stringify({ approved: true }),
      },
    });

    expect(paused).toMatchObject({
      status: ExecutionStatus.Paused,
      pending: [{ step: "clerk-agent", toolCall: { tool: "save-note-tool" } }],
    });
    expect(resumed.isError).toBeFalsy();
    expect(JSON.parse(textOf(resumed))).toEqual({ text: "Saved." });
  });

  it("#1320e: resume_workflow takes a free-text reply or a decision, exactly one", async () => {
    const book = new ScriptBook();
    const stubs = new McpStubs(book);
    stubs.stubOf("notes").thenReturn({ write_file: () => Promise.resolve({ content: "ok" }) });
    book
      .scriptOf("agent:clerk-agent")
      .thenReturn(callTool(SaveNote, { title: "a", text: "b" }), replyWith("Saved."));
    const client = await connected(book, stubs);
    const started = await client.callTool({
      name: "chat-workflow-start",
      arguments: { text: "save a note" },
    });
    const paused = JSON.parse(textOf(started)) as PausedReply;
    const pauseId = paused.pending[0]?.pauseId;

    const both = await client.callTool({
      name: "resume_workflow",
      arguments: { pauseId, decision: "{}", reply: "yes" },
    });
    const neither = await client.callTool({ name: "resume_workflow", arguments: { pauseId } });
    // a channel with no reply interpreter refuses the reply: it reached `app.resume` as a reply
    const reply = await client.callTool({
      name: "resume_workflow",
      arguments: { pauseId, reply: "yes, save it" },
    });

    expect(both.isError).toBe(true);
    expect(neither.isError).toBe(true);
    expect(textOf(both)).toMatch(/not both/);
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toMatch(/interpreter/i);
  });

  it("#261: a session runs in its caller's tenant and owner — the start and its resume alike", async () => {
    const book = new ScriptBook();
    const stubs = new McpStubs(book);
    stubs.stubOf("notes").thenReturn({ write_file: () => Promise.resolve({ content: "ok" }) });
    book
      .scriptOf("agent:clerk-agent")
      .thenReturn(callTool(SaveNote, { title: "a", text: "b" }), replyWith("Saved."));
    const session = { tenant: { tenantId: "acme" }, ownerId: "dana" };
    const client = await connected(book, stubs, session);

    const started = await client.callTool({
      name: "chat-workflow-start",
      arguments: { text: "save a note" },
    });
    const paused = JSON.parse(textOf(started)) as PausedReply;
    const resumed = await client.callTool({
      name: "resume_workflow",
      arguments: {
        pauseId: paused.pending[0]?.pauseId,
        decision: JSON.stringify({ approved: true }),
      },
    });

    expect(resumed.isError).toBeFalsy();
    expect(JSON.parse(textOf(resumed))).toEqual({ text: "Saved." });
    const [app] = opened;
    await expect(app?.cancel(paused.threadId)).rejects.toThrow(/thread/i);
  });

  it("an invalid workflow input or an unknown pause is an MCP error result", async () => {
    const client = await connected();

    const badStart = await client.callTool({
      name: "chat-workflow-start",
      arguments: { text: "" },
    });
    const badResume = await client.callTool({
      name: "resume_workflow",
      arguments: { pauseId: "missing", decision: "{}" },
    });

    expect(badStart).toMatchObject({ isError: true });
    expect(textOf(badStart)).toMatch(/^Error: .*text/);
    expect(badResume).toMatchObject({ isError: true });
    // the unknown pause is named by its key, never by the id the caller sent (#1307e, M2)
    expect(textOf(badResume)).toMatch(/has no pause/);
    expect(textOf(badResume)).not.toMatch(/missing/);
  });

  it("exporting a tool the workflow does not use fails when the server starts", async () => {
    const app = await createTestAppWith(DeskApplication, offline(new ScriptBook()));
    opened.push(app);
    const [, serverSide] = InMemoryTransport.createLinkedPair();

    await expect(
      connectMcp(plainApp(app), { endpoint: DeskMcp, transport: serverSide }),
    ).rejects.toThrow(/exports EchoCall, which is not a tool of application "desk-application"/);
  });
});
