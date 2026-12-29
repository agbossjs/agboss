# MCP (Model Context Protocol)

`@agboss/core/mcp` works both ways:

- **Using MCP servers** — `@McpServer` declares a server and the server tools the workflow uses; a
  `@Tool` that calls it lists it in its `deps` (the server is connected at start). See
  [Components → MCP](Components#mcp) and [Tools](Tools).
- **Exposing tools over MCP** — `@McpEndpoint` lists the tools to offer to MCP clients (Claude Desktop,
  other agents) and is listed in `@Application({ endpoints })`; `mcpHttpListener` serves it over
  Streamable HTTP, `connectMcpStdio` over stdio, `connectMcp` over any transport. This page is about
  this side.

## 1. What to expose — `@McpEndpoint`

<!-- snippet-context
import { Tool, WorkflowStart } from "@agboss/core";
import { Text, WorkflowStartTextDto } from "@agboss/core/dto";
class IssueQuery { @Text() query!: string; }
class Issues { @Text() text!: string; }
@Tool({ name: "search-issues-tool", description: "Searches the tracker", effect: "read-only", input: IssueQuery, output: Issues })
class SearchIssues { execute(): Promise<Issues> { return Promise.resolve({ text: "" }); } }
-->

```ts
// src/mcp/job-scout.mcp-endpoint.ts
import { McpEndpoint } from "@agboss/core/mcp";

@McpEndpoint({
  name: "job-scout-mcp",
  version: "1.0.0",
  description: "Searches the tracker",
  tools: [SearchIssues], // tools of the application's workflows
})
export class JobScoutMcp {}
```

- A `@Tool` export runs through the same adapter as an agent's tool call: its input and output DTOs
  become the JSON Schemas, both are validated, its timeout applies, it gets a `callId`. It must be
  a tool of the application's workflows (one of its agents' tools), else the application is refused at
  assembly naming it.
- The endpoint is listed in `@Application({ endpoints: [JobScoutMcp] })`; an endpoint no application
  lists is `[application.endpoint-unlisted]` when its listener is made.

## 2. Serving it locally (stdio)

For Claude Desktop and other local clients, `connectMcpStdio` talks over stdin/stdout:

<!-- snippet-context
import { createApp } from "@agboss/core";
declare class JobScoutApplication {}
declare class JobScoutMcp {}
-->

```ts
import { connectMcpStdio } from "@agboss/core/mcp";

const app = await createApp(JobScoutApplication);
const connection = await connectMcpStdio(app, {
  endpoint: JobScoutMcp,
  session: { tenant: { tenantId: "acme" } }, // who every call of this local client runs as
});
// serves until stdin closes; `await connection.close()` ends it earlier
```

## 3. Serving it over HTTP

`mcpHttpListener(app, { endpoint, publicUrl, authenticator?, allowAnonymous?, base?, maxBodySize?,
onError? })` is a Node request handler, symmetric with `a2aHttpListener`. Every request is admitted on
its own before anything of it is read as MCP: a signed mesh peer (`X-AGBoss-Mesh`, verified against
this very request) or a caller the `@HttpAuthenticator` judges. A session belongs to the identity
that opened it (`Mcp-Session-Id`): another caller's request naming its id is answered "no such
session". The caller's tenant and owner come from the authenticator, never from a call's arguments;
components read them through their `ExecutionContext` — authorization stays out of the tools' code
([Context and Authorization](Context-And-Authorization)). Without an authenticator the listener is
refused unless `allowAnonymous: true` is set, and an application that serves several instances' MCP
sets `publicUrl` (required with an `@Mesh`).

<!-- snippet-context
import { type App } from "@agboss/core";
import { mcpHttpListener } from "@agboss/core/mcp";
declare const app: App;
declare class JobScoutMcp {}
-->

```ts
import { createServer } from "node:http";

const handle = mcpHttpListener(app, {
  endpoint: JobScoutMcp,
  publicUrl: "https://agents.example.com/mcp",
  allowAnonymous: true, // dev only: list an @HttpAuthenticator as `authenticator` in production
});

createServer(handle).listen(3001);
```

`connectMcp(app, { endpoint, transport, session })` takes any MCP wire transport instead (e.g. in
tests, an in-memory pair).

### When a call fails (#1619)

`McpServerClient.call` throws `McpError.Unavailable` for a call its server failed. Its
`isNotExecuted` is `true` only when the call certainly did not run:

- it never left: a `getHeaders()` that throws, a server not connected, or no connection to it (DNS, a
  refused connection, a failed TLS handshake) as long as no request of the call was ever written. MCP
  over HTTP uses the global `fetch`: an application that replaces it must not send a call through something
  else first (a relay, then directly), for its last try would speak for both;
- its arguments break the `inputSchema` that the server listed for the tool (#1843): they are checked before
  the call is sent. The model that wrote them reads which field breaks which rule, never the value;
- the server could not read it: a JSON-RPC error `-32700` or `-32600` under a **null** `id`, as plain
  JSON with a 200, 400, 404, 405, 413, 415 or 422;
- the listener of an AGBoss application refused it before any work (`mcp.body-not-json`,
  `mcp.session-not-found`, `mcp.not-found`), when the class declares it as one (`target.application`).

Without it **the call may have run**: a 401, a 403, a 429, a 5xx, a gateway's page, a reset connection,
an error that comes in an event stream, an `isError` result, any error over stdio, and every JSON-RPC
error under the request's own `id`. `-32602` is no exception: servers on the official SDKs answer it
after the tool ran, for a result that fails its output schema. The framework makes no failed call
again (but for a dropped session, below): the step fails with the error, the steps before it are undone, and
`.onError(McpError.Unavailable, …)` takes it. A model whose tool made the call reads that it may have
run and must not be made again before its effect is checked. One call is made again: a server that dropped
its session (a restart, an idle timeout) answers 404 to a request that carries the session's id; the next call
opens a new session and checks the contract again (#1609), and the call that met the 404 is repeated there, once,
only when it names its `callId` and is signed for an AGBoss application (`target.application`). An answer that does not fit the declared output is
`McpError.Contract`, and its message says that the call has run (#1763).

Connecting to a server is bounded (#1609): every page of its `tools/list` is read, at most 1000 pages and
10,000 tools — a server that lists more is `McpError.Contract` —, and the handshake with the whole list takes at most two
minutes, else `McpError.Unavailable`. It holds at start and for a new session alike; closing the application ends it at once.

One session serves the callers of the application. It is opened in the async context the application started in, a later one too, so
`getHeaders()` that reads whom the host serves now gives a handshake nobody's identity (#1609). A server that binds a session to the
identity that opened it — an AGBoss listener does — answers a call that carries another one 404: that call fails, and the
session stays open for the others. Before a session is given up the server is asked with a `ping` under the opener's identity, and only a
404 to that ends it; a session given up is ended with an HTTP `DELETE`. So give such a server one identity in `getHeaders()`, and pass
whom a call is for in its arguments.

The tenant that `@Mesh` signs for a peer with `propagateTenant` is an identity too, when the peer's own `@Mesh` trusts it. Then the
application keeps one session per tenant over HTTP (#1609). It learns it from the peer: a call goes in the application's session, and one
answered 404 there while the `ping` of its opener is answered did not run, and is made in a session of its tenant; once that worked,
later calls go to their tenant's session at once. A peer that does not trust the tenant keeps the one session.
That lasts while the client runs: after you change `propagateTenant` on the peer, restart its clients. A tenant's session is
opened by the tenant's first call, with a contract check of its own, and used by that tenant's calls alone. One
with no call for five minutes is ended with a `DELETE`. At most 100 are kept per server and application instance: a further tenant ends
the one idle longest, or waits, within its call's own timeout, while all of them are at work.

The check of the arguments refuses only what the schema surely forbids; whenever that is not sure, the call goes out. It reads the dialects 2020-12 (a
schema that names none), draft-07 and draft-06. No expression of a server runs here, for it could hold up the
process and may be read differently over there: `pattern`, `patternProperties`, `format`, `uniqueItems`,
`multipleOf` (a decimal is no exact multiple in binary), `$dynamicRef`, `unevaluatedProperties` and `unevaluatedItems` are left to the server. A schema of another dialect, one that does
not compile, a check that takes too many steps, or arguments of more than 20,000 characters as JSON stop no call: such a call goes out unchecked, and the log says so
once per tool (`mcp.arguments-unchecked`). The text for the model names the arguments, and a map's keys are such names.

A call that moves money goes through [`Idempotency.sendOnce`](Several-instances), which keeps an
unknown one on the operator's list (`app.pendingOutboundCallsOf`) and asks its `recovery` before
anything is sent again:

```ts
import { McpError } from "@agboss/core/mcp";

// an option of `sendOnce`: only what certainly never ran is a definite failure
export const isDefiniteFailure = (error: unknown): boolean =>
  error instanceof McpError.Unavailable && error.isNotExecuted === true;
```

## 4. Calls between AGBoss applications — `_meta` (#398)

An AGBoss application's `@McpServer` calls made inside an execution send `_meta`:

- `callId` — the step's `executionContext.step.idempotencyKey` (over an MCP server, the execution id and
  this key follow the caller's stable identity — tenant, owner, peer, tool and `callId` — not the MCP session,
  so a retry after a reconnect, an idle timeout or a restart repeats the same call; an anonymous caller,
  with no tenant, owner or peer, is no one principal: its key is per session, a retry in a new session is a new call), so an AGBoss MCP server answers a
  repeated call as the same one (its call frame's key follows it);
- `"agboss.dev/mesh"` — the mesh envelope ([A2A → The mesh](A2A#6-the-mesh--call-chains-hops-and-loops-398)),
  the same unsecured JWS as the `agboss-mesh` header;
- `traceparent`, `tracestate` — the W3C trace context of the calling step; the endpoint continues a verified peer's, and
  `mcpHttpListener({ trustIncomingTraceContext })` decides for the others ([Tracing](Tracing#one-trace-across-processes-queues-pauses-and-takeovers)).

Outside an execution nothing is sent. The endpoint reads `_meta["agboss.dev/mesh"]` as a claim
(a malformed one is ignored): a chain that already passed through this application's tool — an
exported tool, each an entry of the chain — or that is as long
as its mesh's hop limit (`@Mesh({ maxHops })`, named by `@Application({ mesh })`) is refused before it runs, with an error result whose
`_meta["agboss.dev/error"]` is `{ code: "limit.mesh-loop" | "limit.hops", error, details }`. An
admitted start runs with the chain (its own calls carry it on); an execution or a tool that fails
with one of these limits answers the same way. The AGBoss client throws such a result as
`LimitError.MeshLoop` / `LimitError.Hops` — the calling step fails with it, and
`McpServerClient.call` passes it on as it is.

**Trusted peers (#398 PR 2).** With `@Application({ mesh })` the envelope is signed
([A2A → Trusted peers](A2A#trusted-peers--signed-envelopes-398-pr-2)) and its `bodyHash` is the hash
of the call's `JSON.stringify(arguments)`. The peer is named by `mcpHttpListener`, from the signed mesh header it verified against the request
(`X-AGBoss-Mesh`) against the `@Mesh({ peers })` public keys. `connectMcp` takes no `peer` option: the client signs its outgoing requests with its own `@Mesh({ signingKey })`, and the peer is only ever named on the serving side; a `connectMcpStdio` connection never names one, its caller is the host's. A call whose envelope carries that peer's valid signature,
unexpired, for these arguments is trusted: it runs on the caller's budget (`caller-budget`),
deadline and origin, and its result's `_meta["agboss.dev/report"]` is the signed run report the
AGBoss client verifies and records (`mcp:<issuer>` spend, `ToolCallRecord.remote`). A bad signature,
an expired envelope or other arguments are refused before anything runs — an error result with
`_meta["agboss.dev/error"]` `{ code: "mesh.signature-invalid" | "mesh.envelope-expired" |
"mesh.body-mismatch" }`. A trusted call with a `_meta.callId` (the AGBoss client sends the calling
step's idempotency key) is deduplicated in the application's `MeshRequestRepository` by `(tenant,
owner, peer, callId)` (#398 PR 2b; an A2A v1.0 task by its `messageId`, #808): a repeat gets the kept result without
running again, one while the first still runs an error result with `_meta["agboss.dev/error"]`
`{ code: "mesh.request-in-progress" }`; a call that threw, or was refused before any step ran (a budget, a stopping
instance, #1609), is forgotten, so it may be made again; one that failed once a step ran is kept, for it may have had effects. Untrusted calls are never
deduplicated.
