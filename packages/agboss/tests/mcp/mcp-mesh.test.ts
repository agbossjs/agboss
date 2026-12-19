import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { App } from "../../src/app/types.js";
import { McpServerClient } from "../../src/components/mcp-client.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { connectMcp, McpEndpoint } from "../../src/mcp/index.js";
import { plainApp } from "../helpers/mcp-plain-app.js";
import { encodeMeshEnvelope } from "../../src/mesh/mesh-envelope-codec.js";
import type { MeshHop } from "../../src/mesh/mesh-hop.js";
import { connectMcpServers, mcpResultValue, mcpServer } from "../../src/tools/index.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { testFrame } from "../helpers/frame.js";
import { offline } from "../a2a/fixtures/remote.workflow.js";
import { meshAppOf, PeerQuestion, PeerReply } from "../a2a/fixtures/mesh.workflow.js";
import { AGENT_URL, scripts, SdkAgent } from "../a2a/client/support/sdk-agent.js";

const apps: App[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const claimed = (callChain: readonly MeshHop[]): string =>
  encodeMeshEnvelope({
    schema: 1,
    issuer: "elsewhere-application",
    origin: {
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: { name: "elsewhere-workflow", version: "1.0.0" },
      step: { component: "ask-agent", idempotencyKey: "root-1:ask-agent:1:call_1" },
    },
    callChain,
  });

const elsewhere: MeshHop = {
  application: "elsewhere-application",
  start: "elsewhere-workflow-start",
  executionId: "root-1",
};

/** The orders application served over MCP (its start and its tool), and a client connected to it. */
async function served(book: ScriptBook, peerUrl: string, maxMeshHops?: number) {
  const parts = meshAppOf({
    name: "orders",
    peerUrl,
    ...(maxMeshHops === undefined ? {} : { maxMeshHops }),
  });
  @McpEndpoint({ name: "orders-mcp", version: "1.0.0", tools: [parts.MeshStart, parts.CallPeer] })
  class OrdersMcp {}
  const app = await createTestAppWith(parts.MeshApplication, offline(book));
  apps.push(app);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connectMcp(plainApp(app), { endpoint: OrdersMcp, transport: serverSide });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientSide);
  return { client, parts };
}

describe('#398 PR 1: an MCP server reads _meta["agboss.dev/mesh"]', () => {
  it("a loop back to an exported start is refused before it runs, the limit in _meta", async () => {
    const book = new ScriptBook();
    const { client } = await served(book, "http://unused");
    const own = {
      application: "orders-application",
      start: "orders-workflow-start",
      executionId: "o-1",
    };

    const result = await client.callTool({
      name: "orders-workflow-start",
      arguments: { text: "hi" },
      _meta: { "agboss.dev/mesh": claimed([own, elsewhere]) },
    });

    expect(result.isError).toBe(true);
    expect(result._meta?.["agboss.dev/error"]).toMatchObject({
      code: "limit.mesh-loop",
      details: { entry: { application: "orders-application", start: "orders-workflow-start" } },
    });
    expect(book.scriptOf("agent:orders-desk-agent").requests).toHaveLength(0);
  });

  it("an exported tool counts as an entry: a chain as long as maxMeshHops is refused", async () => {
    const { client } = await served(new ScriptBook(), "http://unused", 1);

    const result = await client.callTool({
      name: "orders-call-peer-tool",
      arguments: { question: "q" },
      _meta: { "agboss.dev/mesh": claimed([elsewhere]) },
    });

    expect(result._meta?.["agboss.dev/error"]).toMatchObject({
      code: "limit.hops",
      details: { maxMeshHops: 1, hops: 2 },
    });
  });

  it("an admitted start runs with the chain: its own calls carry it on, the trace of an unverified caller linked to, not continued (#1611)", async () => {
    // the peer is an A2A v1.0 agent (#809): the chain rides its message's metadata, the trace a header
    const remote = new SdkAgent({
      script: scripts.completeWith({ data: { text: "peer says hi" } }),
      agboss: { idempotencyRetention: 86_400_000 },
      skills: ["peer-workflow-start"],
    });
    vi.stubGlobal("fetch", remote.fetcher);
    const book = new ScriptBook();
    const { client, parts } = await served(book, AGENT_URL);
    book
      .scriptOf("agent:orders-desk-agent")
      .thenReturn(callTool(parts.CallPeer, { question: "q" }), replyWith("done"));
    const trace = "0af7651916cd43dd8448eb211c80319c";

    const result = await client.callTool({
      name: "orders-workflow-start",
      arguments: { text: "hi" },
      _meta: {
        "agboss.dev/mesh": claimed([elsewhere]),
        traceparent: `00-${trace}-b7ad6b7169203331-01`,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(remote.envelopes[0]?.envelope).toMatchObject({
      callChain: [elsewhere, { application: "orders-application", start: "orders-workflow-start" }],
    });
    const sent = remote.received.find((request) => request.method === "SendMessage");
    // an unclaimed-by-signature caller does not pick the trace of the call (#1611): a trace of its own
    expect(sent?.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(sent?.headers.traceparent).not.toContain(trace);
  });

  it("a malformed envelope is ignored: the call runs", async () => {
    const book = new ScriptBook();
    const { client } = await served(book, "http://unused");
    book.scriptOf("agent:orders-desk-agent").thenReturn(replyWith("ok"));

    const result = await client.callTool({
      name: "orders-workflow-start",
      arguments: { text: "hi" },
      _meta: { "agboss.dev/mesh": "not.a-jws" },
    });

    expect(result.isError).toBeFalsy();
  });
});

describe("#398 PR 1: the AGBoss MCP client sends _meta and reads a mesh limit", () => {
  /** An MCP server that keeps every call's `_meta` and answers with `answer`. */
  async function recordingServer(answer: Record<string, unknown>) {
    const metas: unknown[] = [];
    const mcp = new McpServer({ name: "kb", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        { name: "search", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      ],
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, (request) => {
      metas.push(request.params._meta);
      return answer;
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverSide);
    const kb = mcpServer("kb");
    const search = kb.tool({
      tool: "search",
      description: "Search",
      input: z.object({ q: z.string() }),
      output: z.string(),
    });
    const connections = await connectMcpServers(
      {
        kb: {
          transport: McpTransport.Stdio,
          command: "unused",
          // #398 PR 3: the AGBoss application behind it — the envelope's audience
          target: { application: "kb-application", endpoint: "kb-mcp-expose" },
        },
      },
      [kb],
      [search],
      {},
      () => clientSide,
    );
    return { metas, search, connections };
  }

  const ctx = { signal: new AbortController().signal, reportCost: () => undefined };

  it("inside an execution: _meta.callId is the step's key, with the envelope and traceparent", async () => {
    const { metas, search, connections } = await recordingServer({
      content: [{ type: "text", text: "hit" }],
    });
    const frame = testFrame();
    const mesh = { chain: [elsewhere] };

    await runInFrame({ ...frame, execution: { ...frame.execution, mesh } }, () =>
      search.invoke({ q: "x" }, ctx),
    );
    await search.invoke({ q: "y" }, ctx); // outside any execution
    await connections.close();

    const sent = metas[0] as Record<string, unknown> | undefined;
    const envelope: unknown = JSON.parse(
      Buffer.from(String(sent?.["agboss.dev/mesh"]).split(".")[1] ?? "", "base64url").toString(),
    );
    expect(envelope).toMatchObject({ audience: "kb-application" });
    expect(metas[0]).toMatchObject({
      callId: frame.step.idempotencyKey,
      "agboss.dev/mesh": expect.stringMatching(/^eyJ[\w-]+\.[\w-]+\.$/),
      traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/),
    });
    expect(metas[1]).toBeUndefined();
  });

  it("an error result carrying a mesh limit throws it typed, whatever the server's text", () => {
    const details = {
      entry: { application: "kb-application", start: "search" },
      chain: [elsewhere],
    };
    const raw = {
      isError: true,
      content: [{ type: "text", text: "Error: looped" }],
      _meta: { "agboss.dev/error": { code: "limit.mesh-loop", error: "looped", details } },
    };

    expect(() => mcpResultValue(raw, z.string())).toThrow(LimitError.MeshLoop);
  });

  it("McpServerClient.call passes a mesh limit on as it is", async () => {
    const tools = { search: { input: PeerQuestion, output: PeerReply } };
    class KbServer extends McpServerClient<typeof tools> {}
    const server = new KbServer();
    const limit = new LimitError.Hops({
      meshEntry: { application: "kb-application", start: "search" },
      callChain: [elsewhere],
      maxMeshHops: 1,
    });
    server.attachServerTools(
      new Map([
        [
          "search",
          {
            invoke: () => Promise.resolve({ kind: "error", message: limit.message, cause: limit }),
          },
        ],
      ]),
    );

    const call = server.call("search", { question: "q" });

    await expect(call).rejects.toBe(limit);
  });
});
