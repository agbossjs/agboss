/**
 * #1609: an application calls the MCP tools of a peer that trusts its tenants (`@Mesh({ peers: [{ propagateTenant }] })` on both
 * sides). The peer's listener binds a session to the whole identity that opened it, the signed tenant included, so the client
 * keeps one session per tenant it signs — once the peer showed that it takes the tenant, which the client's own settings do not
 * say: to a peer that does not, every session is one caller's, and it caps them. Two whole applications here, over HTTP.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/app/types.js";
import { Application } from "../../src/application/application.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { McpServer } from "../../src/components/decorators.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  Agent,
  ExecutionContext,
  inline,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { McpEndpoint, mcpHttpListener } from "../../src/mcp/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { meshEnv, meshEnvOf, meshKeyPair, meshOf } from "../a2a/fixtures/mesh-keys.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";

class Question {
  @Text() question!: string;
}
class Served {
  @Text() text!: string;
}

/** What the peer ran, in order: the tenant and the question. */
const ran: string[] = [];

@Tool({
  name: "whose-tool",
  description: "Whom the call is for",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: Question,
  output: Served,
  deps: [ExecutionContext],
})
class WhoseTool {
  constructor(private readonly context: ExecutionContext) {}
  execute({ question }: Question): Promise<Served> {
    const { tenantId } = this.context.tenant;
    ran.push(`${tenantId}: ${question}`);
    return Promise.resolve({ text: tenantId });
  }
}

@McpEndpoint({ name: "desk-mcp", version: "1.0.0", tools: [WhoseTool] })
class DeskMcp {}

@WorkflowStart({ name: "idle-workflow-start", description: "Unused", input: WorkflowStartTextDto })
class IdleStart {}
@WorkflowFinish({
  name: "idle-workflow-finish",
  description: "Unused",
  output: WorkflowFinishTextDto,
})
class IdleFinish {}
@Agent({
  name: "idle-agent",
  description: "Holds the peer's tool in its workflow",
  model: "test/idle",
  prompt: inline("x"),
  tools: [WhoseTool],
})
class IdleAgent {}
@Workflow({
  name: "idle-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 }, tools: { maxToolCalls: 2 } },
  flow: [onStart(IdleStart).toAgent(IdleAgent).toFinish(IdleFinish)],
})
class IdleWorkflow {}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  ran.length = 0;
});

const peer = (application: string, propagateTenant = true) => ({
  peers: [{ application, verifyKeys: [meshEnv.peerKey], propagateTenant }],
});

const callerTools = { "whose-tool": { input: Question, output: Served } };

/** The peer `desk-application` behind its listener, and `orders-application`, whose one action calls it. */
async function pair({ isTenantTrusted = true } = {}) {
  const [orders, desk] = [meshKeyPair(), meshKeyPair()];
  @Application({
    name: "desk-application",
    version: "1.0.0",
    workflows: [IdleWorkflow],
    endpoints: [DeskMcp],
    modelProvider: TestModelProvider,
    budgets: TEST_BUDGETS,
    mesh: meshOf("orders-application", peer("orders-application", isTenantTrusted)),
  })
  class DeskApplication {}
  const deskApp = await createTestAppWith(DeskApplication, { processEnv: meshEnvOf(desk, orders) });
  closers.push(() => deskApp.close());
  const at = { origin: "" };
  let handler = mcpHttpListener(deskApp, {
    endpoint: DeskMcp,
    allowAnonymous: true,
    publicUrl: () => at.origin,
    base: "/mcp",
  });
  /** Every request the peer answered: `open` one that names no session, else its method, with its status. */
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const name = req.headers["mcp-session-id"] === undefined ? "open" : String(req.method);
    res.once("finish", () => requests.push(`${name} ${String(res.statusCode)}`));
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  at.origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  @McpServer({
    name: "desk",
    transport: McpTransport.Http,
    url: `${at.origin}/mcp`,
    target: { application: "desk-application", endpoint: "desk-mcp" },
    tools: callerTools,
  })
  class DeskServer extends McpServerClient<typeof callerTools> {}
  @WorkflowStart({
    name: "ask-workflow-start",
    description: "A question",
    input: WorkflowStartTextDto,
  })
  class AskStart {}
  @WorkflowFinish({
    name: "ask-workflow-finish",
    description: "Whose",
    output: WorkflowFinishTextDto,
  })
  class AskFinish {}
  @Action({
    name: "ask-action",
    description: "Asks the peer",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: { message: WorkflowStartTextDto },
    output: WorkflowFinishTextDto,
    timeout: seconds(20),
    deps: [DeskServer],
  })
  class AskAction {
    constructor(private readonly desk: DeskServer) {}
    async execute(input: { readonly message: { readonly text: string } }) {
      return await this.desk.call("whose-tool", { question: input.message.text });
    }
  }
  @Workflow({
    name: "ask-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(AskStart).toAction(AskAction).toFinish(AskFinish)],
  })
  class AskWorkflow {}
  @Application({
    name: "orders-application",
    version: "1.0.0",
    workflows: [AskWorkflow],
    budgets: TEST_BUDGETS,
    mesh: meshOf("desk-application", peer("desk-application")),
  })
  class OrdersApplication {}
  const app: App = await createTestAppWith(OrdersApplication, {
    processEnv: meshEnvOf(orders, desk),
  });
  closers.push(() => app.close());
  const ask = async (tenantId: string, text: string): Promise<unknown> => {
    const { output } = (await execute(app, AskStart, { text }, { tenant: { tenantId } })) as {
      output?: unknown;
    };
    return output;
  };
  /** The peer restarted: its sessions are gone. */
  const restart = (): void => {
    handler = mcpHttpListener(deskApp, {
      endpoint: DeskMcp,
      allowAnonymous: true,
      publicUrl: () => at.origin,
      base: "/mcp",
    });
  };
  return { app, ask, restart, requests };
}

describe("#1609: MCP calls to a peer that trusts the signed tenant", () => {
  it("run at the peer in the tenant of the execution that made them", async () => {
    const { ask } = await pair();

    expect(await ask("acme", "1")).toEqual({ text: "acme" });
    expect(await ask("globex", "2")).toEqual({ text: "globex" });
    expect(await ask("acme", "3")).toEqual({ text: "acme" });
    expect(ran).toEqual(["acme: 1", "globex: 2", "acme: 3"]);
  });

  it("the executions of a tenant share one session, first calls that come together too", async () => {
    const { ask, requests } = await pair();

    const answers = await Promise.all([
      ask("acme", "1"),
      ask("acme", "2"),
      ask("globex", "3"),
      ask("acme", "4"),
    ]);

    expect(answers).toEqual(["acme", "acme", "globex", "acme"].map((text) => ({ text })));
    // the application's own, opened at its start, and one per tenant
    expect(requests.filter((one) => one.startsWith("open"))).toEqual([
      "open 200",
      "open 200",
      "open 200",
    ]);
  });

  it("the peer lost its sessions: each tenant's call is made again in a new one of its own, and runs once", async () => {
    const { ask, restart, requests } = await pair();
    await ask("acme", "1");
    await ask("globex", "2");
    restart();
    requests.length = 0;

    expect(await ask("acme", "3")).toEqual({ text: "acme" });
    expect(await ask("globex", "4")).toEqual({ text: "globex" });

    expect(ran).toEqual(["acme: 1", "globex: 2", "acme: 3", "globex: 4"]);
    expect(requests.filter((one) => one === "open 200")).toHaveLength(2);
  });

  it("a tenant's session with no call for five minutes is ended at the peer, as that tenant", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance"],
      shouldAdvanceTime: true,
    });
    const { ask, requests } = await pair();
    await ask("acme", "1");
    expect(requests.filter((one) => one.startsWith("DELETE"))).toEqual([]);

    await vi.advanceTimersByTimeAsync(minutes(5));

    await vi.waitFor(() => {
      expect(requests.filter((one) => one.startsWith("DELETE"))).toEqual(["DELETE 200"]);
    });
    expect(await ask("acme", "2")).toEqual({ text: "acme" });
  });

  it("the application's end ends the idle ones", async () => {
    const { app, ask, requests } = await pair();
    await ask("acme", "1");
    await ask("globex", "2");

    await app.close();

    expect(requests.filter((one) => one.startsWith("DELETE"))).toEqual([
      "DELETE 200",
      "DELETE 200",
    ]);
  });

  it("only the first call finds out that the peer ties a session to the tenant: the next tenants go to their own at once", async () => {
    const { ask, requests } = await pair();
    await ask("acme", "1");
    expect(requests.filter((one) => one === "POST 404")).toHaveLength(1);

    await ask("globex", "2");
    await ask("acme", "3");

    expect(requests.filter((one) => one === "POST 404")).toHaveLength(1);
  });

  it("the peer lost the application's session before any tenant called: the first call still runs, once", async () => {
    const { ask, restart } = await pair();
    restart();

    expect(await ask("acme", "1")).toEqual({ text: "acme" });
    expect(ran).toEqual(["acme: 1"]);
  });

  it("a peer that does not say whether the application's session is open: the call fails, no tenant gets a session", async () => {
    const { ask, requests } = await pair();
    const real = fetch;
    vi.stubGlobal("fetch", (input: string | URL, init: RequestInit = {}) =>
      typeof init.body === "string" && init.body.includes('"method":"ping"')
        ? Promise.resolve(new Response("", { status: 503 }))
        : real(input, init),
    );

    await expect(ask("acme", "1")).rejects.toMatchObject({ isNotExecuted: true });
    expect(requests.filter((one) => one.startsWith("open"))).toEqual(["open 200"]);
    expect(ran).toEqual([]);

    vi.unstubAllGlobals();
    expect(await ask("acme", "2")).toEqual({ text: "acme" });
  });
});

describe("#1609: MCP calls to a peer that does not trust the tenant this application signs", () => {
  it("all go in the one session of the application: more tenants than the peer allows a caller sessions", async () => {
    const { ask, restart, requests } = await pair({ isTenantTrusted: false });

    for (let at = 0; at < 105; at += 1)
      expect(await ask(`tenant-${String(at)}`, String(at))).toEqual({ text: "default" });

    expect(ran).toHaveLength(105);
    expect(requests.filter((one) => one.startsWith("open"))).toEqual(["open 200"]);
    expect(requests.filter((one) => one.endsWith("404") || one.endsWith("429"))).toEqual([]);

    // a session the peer lost is no sign of a tied tenant
    restart();
    expect(await ask("acme", "last")).toEqual({ text: "default" });
    expect(await ask("globex", "after")).toEqual({ text: "default" });
    expect(ran).toHaveLength(107);
    expect(requests.filter((one) => one.startsWith("open"))).toEqual(["open 200", "open 200"]);
  });
});
