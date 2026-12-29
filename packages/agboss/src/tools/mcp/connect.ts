import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpTransport, type McpServerConfig } from "../../config/mcp-server-config.js";
import { McpError } from "../../core/error-families/remote-errors.js";
import { resolvedServerOf, type Env, type ResolvedMcpServer } from "./resolve.js";
import { withAnswerWatch } from "../../mesh/remote-answer-watch.js";
import { callFailureOf } from "./call-failure.js";
import { argumentsCheckOf } from "./arguments-check.js";
import { callIdentityOf } from "./call-identity.js";
import type { McpCaller, McpFacade, McpServerHandle } from "./facade.js";
import {
  MESH_ERROR_META_KEY,
  MESH_META_KEY,
  MESH_REPORT_META_KEY,
  TRACEPARENT,
  TRACESTATE,
} from "../../mesh/mesh-envelope.js";
import { outboundMeshOf, type OutboundMesh } from "../../mesh/outbound-mesh.js";
import { takeRunReport } from "../../mesh/mesh-report.js";
import { inCall, mcpFetchOf } from "./live-fetch.js";
import { contractProblems, endSession, openClient } from "./open-client.js";
import { ServerSessions } from "./server-sessions.js";
import type { AsStarted, McpLink, McpSession } from "./session.js";
import { McpSessionLost } from "./session-lost.js";
import { MAX_TIMER_DELAY } from "../../units/timer-limits.js";
import { meshHttpHeaderOf, type OutboundHttpRequest } from "../../mesh/outbound-http.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ApplicationContext } from "../../flow/context/application-context.js";

/** What a server's handshake says of this application. */
export interface McpIdentity {
  readonly name: string;
  readonly version: string;
  /** The application's context: its mesh signs the handshakes before any execution runs (#1320). */
  readonly application?: ApplicationContext;
  /** Where a tool whose arguments cannot be checked is said, once (#1843). */
  readonly log?: FrameworkLog;
}

/**
 * Makes the transport of one server; `headers` gives the headers its class adds per HTTP request
 * (`getHeaders`).
 */
export type TransportFactory = (
  name: string,
  server: ResolvedMcpServer,
  headers: () => Promise<Record<string, string>>,
  /** The `X-AGBoss-Mesh` header of one HTTP request (#1320); `undefined` → none (not a mesh server, no key). */
  meshHeader?: (request: OutboundHttpRequest) => string | undefined,
) => Transport;

export interface McpConnections {
  readonly close: () => Promise<void>;
}

/**
 * stdio: a process with the resolved env; http: the declared headers under the class's
 * `getHeaders()`, read on every request (`mcpFetchOf`).
 */
export const defaultTransport: TransportFactory = (_name, server, headers, meshHeader) => {
  if (server.transport === McpTransport.Stdio) {
    return new StdioClientTransport({
      command: server.command,
      args: [...server.args],
      env: { ...server.env },
    });
  }
  const send = mcpFetchOf(server, headers, meshHeader);
  return new StreamableHTTPClientTransport(new URL(server.url), { fetch: send });
};

/** The SDK's own timeout of a call, 60 s unless told: out of the way, for `signal` holds the tool's `timeout` (#1609). */
const NO_TIMEOUT = MAX_TIMER_DELAY;

/**
 * The `_meta` of a call made inside an execution (#398): `callId` — the call's own identity (the
 * step's idempotency key, the server, the tool and the call's key), so an AGBoss server answers a
 * repeated call as the same one and two calls of a step never collide —, the mesh envelope and `traceparent`;
 * none outside one.
 */
function callMetaOf(mesh: OutboundMesh): Record<string, string> {
  return {
    callId: callIdentityOf()?.callId ?? mesh.idempotencyKey,
    [MESH_META_KEY]: mesh.envelope,
    [TRACEPARENT]: mesh.traceparent,
    ...(mesh.tracestate === undefined ? {} : { [TRACESTATE]: mesh.tracestate }),
  };
}

/** A result's `_meta`, when it has one. */
const resultMetaOf = (result: unknown): unknown =>
  typeof result === "object" && result !== null ? Reflect.get(result, "_meta") : undefined;

/** The result without its mesh-limit facts (`_meta["agboss.dev/error"]`): what an unverified server said of limits is not read. */
function withoutMeshError(result: unknown): unknown {
  const meta = resultMetaOf(result);
  if (typeof meta !== "object" || meta === null || !(MESH_ERROR_META_KEY in meta)) return result;
  const rest = { ...(meta as Record<string, unknown>) };
  Reflect.deleteProperty(rest, MESH_ERROR_META_KEY);
  return { ...(result as object), _meta: rest };
}

/**
 * `work` in the server's session (#1609). A session the server dropped is opened again for the next call; this one is made
 * again, once, only where a repeat is allowed (`McpSessionLost.mayRepeat`). When no new session opens, the call failed as it did.
 */
async function inSession<T>(
  session: McpSession,
  link: McpLink,
  signal: AbortSignal,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  try {
    return await session.within(link, signal, work);
  } catch (error) {
    if (!(error instanceof McpSessionLost) || !error.mayRepeat) throw error;
    // still open: the 404 was about this caller, whom a new session of the application serves no better
    if (session.isCurrent(link)) throw error;
    const next = await session.link(signal).catch(() => {
      throw error;
    });
    return session.within(next, signal, work);
  }
}

const callerFor =
  (sessions: ServerSessions, audience: string | undefined): McpCaller =>
  (tool, input, signal) =>
    sessions.using(signal, async (session) => {
      // the wire takes plain JSON: a validated input is a DTO class instance, which the SDK's record
      // check refuses (what is sent is what the bodyHash binds)
      const args = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
      const link = await session.link(signal);
      link.check(tool, args);
      // the arguments as sent are what the envelope's bodyHash binds (#398 PR 2), addressed to the
      // server's application when it declares one (PR 3)
      const mesh = outboundMeshOf(JSON.stringify(args), audience);
      const meta = mesh === undefined ? {} : { _meta: callMetaOf(mesh) };
      const params = { name: tool, arguments: args, ...meta };
      const result = await withAnswerWatch(
        audience !== undefined, // `target.application` declares the server an AGBoss application
        () =>
          inSession(session, link, signal, (client) =>
            inCall(signal, () =>
              client.callTool(params, undefined, { signal, timeout: NO_TIMEOUT }),
            ),
          ),
        (error, isNotExecuted) => callFailureOf(error, signal, isNotExecuted),
      );
      const reported = resultMetaOf(result);
      if (mesh !== undefined && typeof reported === "object" && reported !== null)
        takeRunReport("mcp", Reflect.get(reported, MESH_REPORT_META_KEY), mesh.bodyHash);
      // a mesh limit's facts are a verified peer's word only: a server we did not address and sign
      // for (no `target.application`) has its error `_meta` dropped, so its text reaches nothing
      return mesh === undefined || audience === undefined ? withoutMeshError(result) : result;
    });

/** The sessions with the server of `handle`, each checked against the facades `used` when it opens; the first is not open yet. */
function sessionsOf(
  handle: McpServerHandle<string>,
  used: readonly McpFacade[],
  server: { readonly config: McpServerConfig; readonly resolved: ResolvedMcpServer },
  { atStart, makeTransport, identity }: Connecting,
): ServerSessions {
  const audience = server.config.target?.application;
  const open = async (closing: AbortSignal, tenantId?: string): Promise<McpLink> => {
    const transport = makeTransport(handle.name, server.resolved, handle.headers, (request) =>
      meshHttpHeaderOf(audience, request, identity.application, tenantId),
    );
    const { client, tools } = await openClient(transport, identity, closing);
    const problems = contractProblems(used, tools);
    if (problems.length > 0) {
      await endSession(client);
      throw new McpError.Contract({ message: `MCP contract drift:\n- ${problems.join("\n- ")}` });
    }
    // what cannot be checked is said once, not again for every tenant
    const log = tenantId === undefined ? identity.log : undefined;
    return { client, tools, check: argumentsCheckOf(handle.name, tools, log) };
  };
  const sessions: ServerSessions = new ServerSessions({
    atStart,
    open,
    // over stdio nothing is signed, and a session is a process
    signedFor: server.resolved.transport === McpTransport.Http ? audience : undefined,
    listed: (tools) => {
      handle.bind(callerFor(sessions, audience), tools);
    },
  });
  return sessions;
}

/** What every server is connected with. */
interface Connecting {
  readonly atStart: AsStarted;
  readonly makeTransport: TransportFactory;
  readonly identity: McpIdentity;
}

/**
 * Connects every server used by a facade, checks contracts and binds the facades.
 * Any unavailable server or contract difference stops startup (fail fast). `identity` is what the
 * handshake says: the application's name and version.
 */
export async function connectMcpServers(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
  handles: readonly McpServerHandle<string>[],
  facades: readonly McpFacade[],
  env: Env,
  makeTransport: TransportFactory = defaultTransport,
  identity: McpIdentity = { name: "agboss", version: "0.0.0" },
): Promise<McpConnections> {
  // sessions serve every caller: a later one is opened as the first, not as the caller whose call needs it (`getHeaders()`)
  const connecting = { atStart: AsyncLocalStorage.snapshot(), makeTransport, identity };
  const connected: ServerSessions[] = [];
  const closeAll = async (): Promise<void> => {
    handles.forEach((handle) => {
      handle.bind(undefined);
    });
    await Promise.all(connected.map((sessions) => sessions.close()));
  };
  try {
    for (const handle of handles) {
      const used = facades.filter((facade) => facade.mcp.server === handle.name);
      if (used.length === 0) continue;
      const config = servers?.[handle.name];
      // a server used by a facade and not declared: nothing to connect to
      if (config === undefined) throw new McpError.Unavailable();
      const resolved = resolvedServerOf(handle.name, config, env);
      const sessions = sessionsOf(handle, used, { config, resolved }, connecting);
      connected.push(sessions);
      await sessions.start();
    }
  } catch (error) {
    await closeAll();
    throw error;
  }
  return { close: closeAll };
}
