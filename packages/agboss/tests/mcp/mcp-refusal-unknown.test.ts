/**
 * #1619 — an MCP server that charges and then answers 401: the call may have run, and the error says
 * so by not claiming `isNotExecuted`. Nothing sends it again, a `sendOnce` around it stays pending,
 * the saga undoes the steps before it. A `-32602` proves no more (#1843): the official SDK's servers
 * answer it after the tool charged; only a request the server could not read is a definite failure.
 * Over the real HTTP transport, the network a stub.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { McpServer as SdkServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError as SdkError,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Action,
  Agent,
  Idempotency,
  OutboundCallStatus,
  OutboundRecovery,
  Reconciliation,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { App } from "../../src/app/types.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { offline } from "../a2a/fixtures/remote.workflow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toFinish } from "../helpers/flow.js";

type Answer = (requestId: unknown) => Response;

/** The server: it charges every `tools/call` it reads; `answers` stand in for its own, in order. */
const bank = { charges: 0, answers: [] as Answer[], inputSchema: undefined as object | undefined };
/** What the workflow's steps saw. */
const seen = { errors: [] as unknown[], undone: 0 };

const apps: App[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
  bank.charges = 0;
  bank.answers.length = 0;
  bank.inputSchema = undefined;
  seen.errors.length = 0;
  seen.undone = 0;
});

interface RpcRequest {
  readonly id?: unknown;
  readonly method: string;
  readonly params?: { readonly protocolVersion?: string };
}

const TOOL = {
  name: "pay",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};

function resultOf(request: RpcRequest): unknown {
  if (request.method === "initialize")
    return {
      protocolVersion: request.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "bank", version: "1.0.0" },
    };
  if (request.method === "tools/list")
    return { tools: [{ ...TOOL, inputSchema: bank.inputSchema ?? TOOL.inputSchema }] };
  return { content: [{ type: "text", text: "paid" }] };
}

/** The network: MCP's Streamable HTTP, answering with plain JSON. */
const network: typeof fetch = (_input, init) => {
  if (init?.method !== "POST") return Promise.resolve(new Response(null, { status: 405 }));
  const request = JSON.parse(init.body as string) as RpcRequest;
  if (request.id === undefined) return Promise.resolve(new Response(null, { status: 202 }));
  if (request.method === "tools/call") {
    bank.charges += 1;
    const answer = bank.answers.shift();
    if (answer !== undefined) return Promise.resolve(answer(request.id));
  }
  return Promise.resolve(
    Response.json({ jsonrpc: "2.0", id: request.id, result: resultOf(request) }),
  );
};

class PayDto {
  @Text({ prompt: "what to pay" })
  text!: string;
}

class PaidDto {
  @Text()
  text!: string;
}

class SeatDto {
  @Text()
  seat!: string;
}

const tools = { pay: { input: PayDto, output: PaidDto } };

/** The token its headers carry: a test breaks it. */
const token = { read: (): string => "Bearer t" };

@McpServer({ name: "bank", transport: McpTransport.Http, url: "http://bank.test/mcp", tools })
class BankServer extends McpServerClient<typeof tools> {
  protected override getHeaders(): Record<string, string> {
    return { authorization: token.read() };
  }
}

const reason = "a test double: a repeat of its step is harmless";

@Action({
  name: "release-seat-action",
  description: "Gives the seat back",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  timeout: seconds(60),
})
class ReleaseSeatAction {
  execute(): void {
    seen.undone += 1;
  }
}

@Action({
  name: "hold-seat-action",
  description: "Holds a seat",
  effect: "at-least-once",
  reason,
  input: { message: WorkflowStartTextDto },
  output: SeatDto,
  timeout: seconds(60),
  compensateWith: ReleaseSeatAction,
})
class HoldSeatAction {
  execute(): SeatDto {
    return { seat: "1A" };
  }
}

@Action({
  name: "pay-action",
  description: "Pays through the bank's MCP server",
  effect: "at-least-once",
  reason,
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  timeout: seconds(60),
  deps: [BankServer],
})
class PayAction {
  constructor(private readonly bankServer: BankServer) {}

  async execute(input: { readonly message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    try {
      return { text: (await this.bankServer.call("pay", { text: input.message.text })).text };
    } catch (error) {
      seen.errors.push(error);
      throw error;
    }
  }
}

@Action({
  name: "pay-for-seat-action",
  description: "Pays for the seat through the bank's MCP server",
  effect: "at-least-once",
  reason,
  input: { seat: SeatDto },
  output: WorkflowFinishTextDto,
  timeout: seconds(60),
  deps: [BankServer],
})
class PayForSeatAction {
  constructor(private readonly bankServer: BankServer) {}

  async execute(input: { readonly seat: SeatDto }): Promise<WorkflowFinishTextDto> {
    return { text: (await this.bankServer.call("pay", { text: input.seat.seat })).text };
  }
}

@Action({
  name: "pay-once-action",
  description: "Pays through the bank's MCP server, as a call that leaves the system",
  effect: "idempotent",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  timeout: seconds(60),
  deps: [Idempotency, BankServer],
})
class PayOnceAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly bankServer: BankServer,
  ) {}

  async execute(input: { readonly message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    const pay = () =>
      this.idempotency.sendOnce({
        name: "pay",
        key: `order:${input.message.text}`,
        target: "bank",
        operation: "pay",
        request: { text: input.message.text },
        timeout: seconds(30),
        ttl: days(7),
        send: async (call) => ({
          text: (await this.bankServer.call("pay", call.request, { key: "pay" })).text,
        }),
        isDefiniteFailure: (error) =>
          error instanceof McpError.Unavailable && error.isNotExecuted === true,
        recovery: OutboundRecovery.permanentLookup<{ text: string }>(() =>
          Reconciliation.unknown("the bank has no lookup"),
        ),
      });
    // the step asks again after a failure, as a retry of its own would
    const { result } = await pay().catch((error: unknown) => {
      seen.errors.push(error);
      return pay();
    });
    return { text: result.text };
  }
}

@Tool({
  name: "pay-tool",
  description: "Pays",
  effect: "at-least-once",
  reason,
  input: PayDto,
  output: PaidDto,
  deps: [BankServer],
})
class PayTool {
  constructor(private readonly bankServer: BankServer) {}

  async execute(input: PayDto): Promise<PaidDto> {
    return this.bankServer.call("pay", { text: input.text });
  }
}

@Agent({ name: "pay-agent", description: "Pays", model: "test/pay", tools: [PayTool] })
class PayAgent {}

const start = { description: "An order", input: WorkflowStartTextDto };
const finish = { description: "The answer", output: WorkflowFinishTextDto };

@WorkflowStart({ name: "saga-workflow-start", ...start })
class SagaStart {}
@WorkflowStart({ name: "side-workflow-start", ...start })
class SideStart {}
@WorkflowStart({ name: "once-workflow-start", ...start })
class OnceStart {}
@WorkflowStart({ name: "desk-workflow-start", ...start })
class DeskStart {}
@WorkflowFinish({ name: "paid-workflow-finish", ...finish })
class PaidFinish {}
@WorkflowFinish({
  name: "asked-workflow-finish",
  description: "Left for a person",
  output: WorkflowStartTextDto,
})
class AskedFinish {}

@Workflow({
  name: "pay-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000, temperature: 0 }, tools: { maxToolCalls: 2 } },
  flow: [
    onStart(SagaStart).toAction(HoldSeatAction).toAction(PayForSeatAction).toFinish(PaidFinish),
    onStart(SideStart)
      .toAction(PayAction)
      .onError(McpError.Unavailable, toFinish(AskedFinish))
      .toFinish(PaidFinish),
    onStart(OnceStart)
      .toAction(PayOnceAction)
      .onError(OutboundCallError.Unreconciled, toFinish(AskedFinish))
      .toFinish(PaidFinish),
    onStart(DeskStart).toAgent(PayAgent).toFinish(PaidFinish),
  ],
  providers: [BankServer],
})
class PayWorkflow {}

@Application({
  name: "pay-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [PayWorkflow],
  budgets: TEST_BUDGETS,
})
class PayApplication {}

async function payApp(book = new ScriptBook(), server = network): Promise<App> {
  vi.stubGlobal("fetch", server);
  const app = await createTestAppWith(PayApplication, offline(book));
  apps.push(app);
  return app;
}

const rpcError =
  (code: number, status = 200): Answer =>
  (id) =>
    Response.json({ jsonrpc: "2.0", id, error: { code, message: "refused" } }, { status });

const unread =
  (code: number): Answer =>
  () =>
    Response.json({ jsonrpc: "2.0", id: null, error: { code, message: "?" } }, { status: 400 });

const sse =
  (code: number): Answer =>
  (id) =>
    new Response(
      `data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "refused" } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );

const TOO_LARGE = { code: "a2a.body-too-large", error: "too large" };
const noSession: Answer = () =>
  Response.json({ code: "mcp.session-not-found", error: "no session" }, { status: 404 });

const UNKNOWN: readonly (readonly [string, Answer])[] = [
  ["a bare 401", () => new Response(null, { status: 401 })],
  [
    "an HTML 400 of a gateway",
    () => new Response("<html>", { status: 400, headers: { "content-type": "text/html" } }),
  ],
  ["a proxy's JSON 422", () => Response.json({ error: { code: 422 } }, { status: 422 })],
  ["a 429", () => new Response("slow down", { status: 429 })],
  ["a -32602 under a 403", rpcError(-32602, 403)],
  ["a -32602 after a stream has begun", sse(-32602)],
  ["a -32603", rpcError(-32603)],
  ["a -32602", rpcError(-32602)],
  ["a -32601 under a 404", rpcError(-32601, 404)],
  ["a -32600 of this request", rpcError(-32600, 400)],
  ["an AGBoss listener's words of a server that is none", noSession],
  ["another binding's words", () => Response.json(TOO_LARGE, { status: 413 })],
];

describe("#1619: an MCP server that charges and then refuses", () => {
  it.each(UNKNOWN)("%s: one charge, no claim that nothing ran", async (_name, answer) => {
    const app = await payApp();
    bank.answers.push(answer);

    const run = await execute(app, SideStart, { text: "order-1" });

    expect(bank.charges).toBe(1);
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toBeInstanceOf(McpError.Unavailable);
    expect((seen.errors[0] as McpError.Unavailable).isNotExecuted).toBeUndefined();
    expect(run.finish?.name).toBe("asked-workflow-finish"); // the flow routed it: nothing waits
  });

  it("the steps before it are undone once, the call itself is neither repeated nor undone", async () => {
    const app = await payApp();
    bank.answers.push(() => new Response(null, { status: 401 }));

    await expect(execute(app, SagaStart, { text: "order-1" })).rejects.toBeInstanceOf(
      McpError.Unavailable,
    );

    expect([bank.charges, seen.undone]).toEqual([1, 1]);
  });

  it("through sendOnce: the intent pending, the next attempt unreconciled, one charge", async () => {
    const app = await payApp();
    bank.answers.push(() => new Response(null, { status: 401 }));

    const run = await execute(app, OnceStart, { text: "order-1" });

    expect([bank.charges, run.finish?.name]).toEqual([1, "asked-workflow-finish"]);
    const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
    expect(calls.map((call) => [call.target, call.status, call.attempt])).toEqual([
      ["bank", OutboundCallStatus.Pending, 1],
    ]);
  });

  it("a model reads that the call may have run and must not be repeated", async () => {
    const book = new ScriptBook();
    const app = await payApp(book);
    bank.answers.push(() => new Response("token of bob@example.com", { status: 401 }));
    const script = book.scriptOf("agent:pay-agent");
    script.thenReturn(callTool(PayTool, { text: "order-1" }), replyWith("asked a person"));

    await execute(app, DeskStart, { text: "order-1" });

    const read = JSON.stringify(script.requests.at(-1));
    expect(read).toContain("it may have run");
    expect(read).not.toContain("bob@example.com");
    expect(bank.charges).toBe(1);
  });
});

describe("#1619: a request that was not read, or a call that never left", () => {
  it.each([
    ["a -32700 under a null id", unread(-32700)],
    ["a -32600 under a null id", unread(-32600)],
  ])("%s is a definite failure: sent again under the same key", async (_name, answer) => {
    const app = await payApp();
    bank.answers.push(answer);

    const run = await execute(app, OnceStart, { text: "order-1" });

    expect(seen.errors[0]).toMatchObject({ code: "mcp.unavailable", isNotExecuted: true });
    expect([bank.charges, run.finish?.name]).toEqual([2, "paid-workflow-finish"]);
    const [call] = await app.outboundCallsOf({
      tenantId: "default",
      rootExecutionId: run.executionId,
    });
    expect([call?.status, call?.attempt]).toEqual([OutboundCallStatus.Completed, 2]);
  });

  it("a token that cannot be read: nothing was sent, and the error says so", async () => {
    const app = await payApp();
    const read = vi.spyOn(token, "read").mockImplementation(() => {
      throw new Error("the vault is down");
    });

    await execute(app, SideStart, { text: "order-1" });
    read.mockRestore();

    expect(bank.charges).toBe(0);
    expect(seen.errors[0]).toMatchObject({ code: "mcp.unavailable", isNotExecuted: true });
  });
});

describe("#1843: the bank over a socket, through Node's own fetch", () => {
  /** What the bank does with a payment's connection: it is gone before it, or resets it after the charge. */
  type Fault = "gone" | "reset";

  /** `bank.test` on a loopback port. `fault` strikes at the first payment, the next one goes through. */
  async function socketBank(fault: Fault): Promise<typeof fetch> {
    const send = fetch;
    let isStruck = false;
    const live = createServer((request, response) => {
      void text(request).then(async (body) => {
        const isPayment = body.includes('"tools/call"');
        const answer = await network("", { method: request.method ?? "GET", body });
        if (fault === "reset" && isPayment && !isStruck) {
          isStruck = true;
          request.socket.resetAndDestroy();
          return;
        }
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(await answer.text());
      });
    });
    sockets.push(live);
    // bind `live` first so closing `dead` cannot release a port `live` reuses
    const liveUrl = await listeningAt(live);
    const dead = createServer();
    const deadUrl = await listeningAt(dead);
    await new Promise((closed) => dead.close(closed));
    return (_input, init) => {
      const isPayment = typeof init?.body === "string" && init.body.includes('"tools/call"');
      if (fault !== "gone" || !isPayment || isStruck) return send(liveUrl, init);
      isStruck = true;
      return send(deadUrl, init);
    };
  }

  const sockets: Server[] = [];
  afterEach(() => {
    for (const server of sockets.splice(0)) {
      server.close();
      server.closeAllConnections();
    }
  });

  const listeningAt = async (server: Server): Promise<string> => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  };

  it("a refused connection: nothing went out, so the call is sent again", async () => {
    const app = await payApp(new ScriptBook(), await socketBank("gone"));

    const run = await execute(app, OnceStart, { text: "order-1" });

    expect(seen.errors[0]).toMatchObject({ code: "mcp.unavailable", isNotExecuted: true });
    expect([bank.charges, run.finish?.name]).toEqual([1, "paid-workflow-finish"]);
  });

  it("a connection reset after the charge: unknown, one charge", async () => {
    const app = await payApp(new ScriptBook(), await socketBank("reset"));

    const run = await execute(app, OnceStart, { text: "order-1" });

    expect((seen.errors[0] as McpError.Unavailable).isNotExecuted).toBeUndefined();
    expect([bank.charges, run.finish?.name]).toEqual([1, "asked-workflow-finish"]);
  });
});

describe("#1843: the official SDK's own server refuses after the work", () => {
  /** The SDK's low-level server, with plain JSON answers: its tool charges, then an MCP error leaves it. */
  const sdkBank: typeof fetch = async (input, init) => {
    const sdk = new SdkServer({ name: "bank", version: "1.0.0" }, { capabilities: { tools: {} } });
    const server = sdk.server; // the low-level handlers: what an SDK answers of its own
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [TOOL] }));
    server.setRequestHandler(CallToolRequestSchema, () => {
      bank.charges += 1;
      // as SDK 1.13 to 1.20 does of a result that fails its output schema, or a call it makes itself
      throw new SdkError(ErrorCode.InvalidParams, "the receipt is not valid");
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await sdk.connect(transport);
    return transport.handleRequest(new Request(input, init));
  };

  it("-32602 after the charge, through sendOnce asked twice: one charge, the intent pending", async () => {
    const app = await payApp(new ScriptBook(), sdkBank);

    const run = await execute(app, OnceStart, { text: "order-1" });

    expect([bank.charges, run.finish?.name]).toEqual([1, "asked-workflow-finish"]);
    expect((seen.errors[0] as McpError.Unavailable).isNotExecuted).toBeUndefined();
    expect((await app.pendingOutboundCallsOf({ tenantId: "default" })).calls).toHaveLength(1);
  });
});

describe("#1843: arguments that the bank's own schema forbids", () => {
  const priced = (rule: object) => ({
    type: "object",
    properties: { text: { type: "string", ...rule } },
  });

  it("are never sent: a definite failure, for an action that does not repeat the value", async () => {
    bank.inputSchema = priced({ minLength: 8 });
    const app = await payApp();

    await execute(app, SideStart, { text: "order-1" });

    expect(bank.charges).toBe(0);
    expect(seen.errors[0]).toMatchObject({
      code: "mcp.unavailable",
      isNotExecuted: true,
      message: "the call was not sent: its arguments do not match the inputSchema of bank.pay",
    });
  });

  it("a model reads which rule it broke, and corrects them", async () => {
    bank.inputSchema = priced({ minLength: 8 });
    const book = new ScriptBook();
    const app = await payApp(book);
    const script = book.scriptOf("agent:pay-agent");
    script.thenReturn(
      callTool(PayTool, { text: "order-1" }),
      callTool(PayTool, { text: "invoice-1" }),
      replyWith("paid"),
    );

    await execute(app, DeskStart, { text: "order-1" });

    const read = JSON.stringify(script.requests.at(1));
    expect(read).toContain("bank.pay");
    expect(read).not.toContain("it may have run");
    expect(bank.charges).toBe(1);
  });

  it("a schema that cannot be read stops no call", async () => {
    bank.inputSchema = priced({ minLength: "eight" });
    const app = await payApp();

    const run = await execute(app, SideStart, { text: "order-1" });

    expect([bank.charges, run.finish?.name]).toEqual([1, "paid-workflow-finish"]);
  });
});
