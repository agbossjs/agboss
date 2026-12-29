# Health checks

An orchestrator (Kubernetes, Cloud Run, a load balancer) asks each instance two questions: is the
process alive — restart it otherwise — and may it take traffic. An application instance answers
both (#300): `app.checkLiveness()` and `app.checkReadiness()`. By default nothing is opened:
expose the two methods from your own server, or use `serveAppHttp(app)` from `@agboss/core/http`.

| Probe                  | What it checks                                                                                                                                                                                                                                                                                     | I/O                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `app.checkLiveness()`  | the application — `Unhealthy` (`stopping`) from `app.close()` on; the recovery loop and the pause timers — `Unhealthy` (`stopped`, or `stuck: …` when the last sweep or tick ended more than three intervals ago on the `Clock`); the build and the sealed packages, when the instance checks them | none                                                                                                   |
| `app.checkReadiness()` | liveness's components; one `ping()` per storage component; every model provider's circuit breaker (open or half-open → `Degraded`); the executions the framework holds (`Degraded` while any); every `@HealthCheck` of `@Application({ healthChecks })`                                            | one round trip per storage component, the breakers' state, one read of the holds, the project's checks |

Neither call ever rejects. Readiness runs its checks at once, each under its own timeout on the
application's `Clock` (stores and model providers `seconds(2)`, a project check its `timeout`); a
check that throws or passes its timeout is that component's `Unhealthy`, its `reason` the error's
message or `timed out after 2 s`. No check calls a model: a provider's breaker is read from
`RateLimitRepository`, where every instance keeps it ([Model providers](Model-providers#retry-rate-limit-and-circuit-breaker)).

Probes say whether an instance can serve. How full it is — every step slot of
`@Application({ executionLimits: { maxConcurrentSteps } })` taken — is no component: it is `isBusy` on the report
(below), and the numbers (step slots, held leases, the queued work of the whole application) are its
[metrics](Metrics) (#485).

## The report

```json
{
  "status": "degraded",
  "isBusy": false,
  "isAlive": true,
  "isReady": true,
  "components": [
    { "name": "shop-application", "kind": "application", "status": "healthy", "duration": 0 },
    { "name": "recovery-loop", "kind": "recovery-loop", "status": "healthy", "duration": 0 },
    { "name": "pause-timers", "kind": "pause-timers", "status": "healthy", "duration": 0 },
    { "name": "shop-database-storage", "kind": "storage", "status": "healthy", "duration": 1 },
    {
      "name": "openrouter-model-provider",
      "kind": "model-provider",
      "status": "degraded",
      "reason": "circuit breaker open until 2026-10-21T09:01:00.000Z",
      "duration": 0
    },
    { "name": "held-executions", "kind": "held-executions", "status": "healthy", "duration": 3 },
    { "name": "crm-health-check", "kind": "health-check", "status": "healthy", "duration": 42 }
  ]
}
```

- `HealthReport { status, components, isBusy, isAlive, isReady }` — `status` is the worst
  component's: `HealthStatus.Healthy` < `Degraded` < `Unhealthy`. `isAlive` is `status` not
  `Unhealthy`; `isBusy` is `true` while every step slot of the instance is taken (#332, only with
  `@Application({ executionLimits: { maxConcurrentSteps } })`; never `true` without a cap) — orthogonal to `status`, so
  a full queue never hides a `Degraded` component; `isReady` is alive and not busy
  ([Several instances](Several-instances#an-instances-cap-on-steps-332)). Both probes carry them.
- `HealthComponentReport { name, kind, status, reason?, duration }` — `kind` a
  `HealthComponentKind`; `duration` in milliseconds on the `Clock`. The kinds, and which probe has
  them:
  - `Application` (`application`; liveness and readiness) — its `name` the application's.
  - `RecoveryLoop` (`recovery-loop`; both) — `Unhealthy` when `stopped` or stuck.
  - `PauseTimers` (`pause-timers`; both, #940) — the same for the pause timers' ticks.
  - `Build` (`build`; both, #1461) — its `name` the build id; only when the instance checks its
    build, and `Degraded` when it started unattested on purpose, its `reason` why.
  - `PackageProvenance` (`package-provenance`; both, #1485) — one per sealed `@agboss/*` package,
    `name` `<package>@<version> <commit>`; `Degraded` while a signed override stands.
  - `Storage` (`storage`; readiness) — one per storage component (`@DatabaseStorage`,
    `@ClusterStorage`, `@ObjectStorage`, #1321), its `name` the component's: the stores its driver
    creates share a connection, so one `ping()` reaches them all. A store the application replaced
    or brought itself is its own component, named by its class.
  - `ModelProvider` (`model-provider`; readiness) — the provider's `name`; `Degraded` while its
    breaker is open or half-open, `Healthy` for a provider with no breaker.
  - `HeldExecutions` (`held-executions`; readiness, #1458) — `Degraded` while the framework holds
    any execution, its `reason` the count and the reasons.
  - `HealthCheck` (`health-check`; readiness) — a project's `@HealthCheck`, its `name`.

## A project's own check

A dependency of the project — a CRM, a queue, a search index — is checked by a `@HealthCheck`
class: `name` ends with `-health-check`, `timeout` is required, `deps` are injected like any
component's (checked against the constructor by the compiler). `check()` returns a
`HealthCheckResult`, built only with `HealthCheckResult.healthy()`,
`HealthCheckResult.degraded(reason)` or `HealthCheckResult.unhealthy(reason)` — a plain
object does not compile.

```ts file=crm.ts
import { HealthCheck, HealthCheckResult, Injectable, type HealthCheckHandler } from "@agboss/core";
import { seconds } from "@agboss/core/units";

@Injectable()
export class CrmClient {
  ping(): Promise<boolean> {
    return Promise.resolve(true); // e.g. GET /status of the CRM
  }
}

@HealthCheck({ name: "crm-health-check", timeout: seconds(2), deps: [CrmClient] })
export class CrmHealthCheck implements HealthCheckHandler {
  constructor(private readonly crmClient: CrmClient) {}

  async check(): Promise<HealthCheckResult> {
    const isReachable: boolean = await this.crmClient.ping();
    return isReachable
      ? HealthCheckResult.healthy()
      : HealthCheckResult.unhealthy("CRM is unreachable");
  }
}
```

It is listed only in `@Application({ healthChecks: [CrmHealthCheck] })` and created by the
application's container at start (a missing dependency fails the start). The assembly checks the
list with the application's other rules, every violation at once: `[health.not-a-health-check]` (a
class without the decorator), `[name.kind-suffix]` (a name without `-health-check`),
`[health.duplicate-name]` (two checks of one name).

## Exposing the probes

In Kubernetes and the platforms like it — the periods, the thresholds and why liveness must outlast a
frozen pod's takeover: [Deploying on Kubernetes](Deploying-on-Kubernetes).

`@agboss/core/http` serves them with no dependency beyond `node:http` (#1617): `/livez` and
`/health/live`, `/readyz` and `/health/ready`, the body the verdict as JSON — `status`, `isAlive`, `isBusy`, `isReady`, never a component, a reason or a
name of a store (a probe may be reached by anyone). `detailedHealthPath: "/internal/health"` serves the whole report, `503` while not ready, on a
path the host names and keeps to its own network. A probe that answers `503` for an unhealthy component writes the unhealthy ones (name, kind, status) to the log at `warn` and gives `onError` the whole report (`error.report`) — its reasons may carry raw dependency text, so the host keeps them out of its logs. It does so once until what is unhealthy changes, however often the probe is asked; a `503` of an instance that is only busy, or stopping, is told to nobody. Liveness is `503` once the instance
is `Unhealthy`; readiness is `503` when it is not `isReady` — `Unhealthy`, **or busy**: while every step slot
of `@Application({ executionLimits: { maxConcurrentSteps } })` is taken `/readyz` answers `503` with `"isBusy": true`, so the load
balancer sends the next request to another instance (`readyWhenBusy: true` keeps a busy instance in rotation).
A `Degraded` instance is ready: its fallback provider answers, or its calls fail fast while the breaker is open.

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
-->

```ts
import { serveAppHttp } from "@agboss/core/http";

// listens on 8080; SIGTERM and SIGINT close it in order and the process exits 0
await serveAppHttp(app, { port: 8080 });
```

The same adapter mounts what the process serves beside the probes — an `@A2AEndpoint` and an `@McpEndpoint`
(`endpoints`), the webhooks of `@Channel`s (`webhooks`: a listener says its `kind` — `"raw-body"`, whose
`handle(request)` is given the request with its body read — `body`, the text, and `rawBody`, the bytes as they were sent, which a signature is checked against — or `"node-http"`, whose
`handle(req, res)` is given the request itself, its body unread — and may have the `settled()` that says its
background work is done), any other
node handler (`routes`) and the remote control plane (`controlPlane`, default `/control/v1`):

<!-- snippet-context
import type { App } from "@agboss/core";
declare const app: App;
declare class OrdersA2AEndpoint {}
declare class DeskMcpEndpoint {}
declare const slack: {
  kind: "raw-body";
  handle: (request: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string; rawBody: Uint8Array }) => Promise<{ status: number; body?: string }>;
  settled: () => Promise<void>;
};
-->

```ts
import { serveAppHttp } from "@agboss/core/http";
import { seconds } from "@agboss/core/units";

const server = await serveAppHttp(app, {
  publicUrl: "https://agents.example.com",
  endpoints: [
    { endpoint: OrdersA2AEndpoint, base: "/a2a", allowAnonymous: true },
    { endpoint: DeskMcpEndpoint, base: "/mcp", allowAnonymous: true },
  ],
  webhooks: [{ path: "/hooks/slack", listener: slack }], // { kind: "raw-body", handle, settled }
  preStopDrainDelay: seconds(5),
});
await server.close({ timeout: seconds(25) });
```

Two mounts that take one path — a probe, a webhook, an endpoint's base, a route — and a webhook listener that says no
`kind` (a bare function) are refused when the adapter is made (`ConfigError.Option`), before anything listens. `createAppFetchHandler(app, options)` is the same
adapter as `(request: Request) => Promise<Response>` for a runtime that speaks the Web Fetch API, and
`createAppHttpHandler(app, options)` gives the node `listener`, the `fetch` function and `drain()`.

**The drain.** `close()` — and the first `SIGTERM` or `SIGINT` — runs in this order: `/readyz` is `503` with `"reason":
"stopping"` at once (no store is asked), the connections stay open for `preStopDrainDelay` (the balancer is
still taking the pod out), then the server stops listening and closes its idle connections, the last answer of every other
connection says `Connection: close`, the requests in flight and every mount's `settled()` are awaited — an answer until its last byte has left,
however slowly the client reads —, then the connections left — a client that connected and sent nothing, and at the deadline a stream of your own, a blocking
call, a client that does not read — are closed, and last `app.close(options)` runs. A webhook's background dispatch (Slack's `ackWithin`) is
finished before the stores close. A second signal does not kill the process in the middle of it: it cuts the wait
and has `app.close` interrupt the running steps at once, as `createApp({ handleSignals: true })` does. The process is kept alive until all of it is done.

**The exit code** of a stop by a signal is `0` when everything ended by itself or a second signal cut the wait, and `1` when `drainTimeout` passed with work left
(a warning `http.drain-cut-short`; `app.close` ran all the same) or `app.close` failed (an error `http.close-failed`). The resumable streams below never cause it. A stream your handler
writes itself does: end it in the handler's own time.

**Resumable streams.** `writeExecutionSse`, `executionSseResponse` and the streaming methods of an `@A2AEndpoint` do not hold a
stop. Once `preStopDrainDelay` has passed and the server no longer listens, each is ended whole with `retry: 1000` as its last
frame (a client that has not taken it within one second is cut). The execution is not touched, and the client goes on from its last event:
an `EventSource` by itself with `Last-Event-ID`, an A2A client with `SubscribeToTask`.

- **With several instances** a client that reconnects at once cannot meet the stopping one: that one refuses connections. The
  balancer must have taken it out by then, so set `preStopDrainDelay` (or a `preStop` hook) to the time that takes.
- **With one instance** nobody serves the stream until the next process is ready. A refused connection is tried again by an
  `EventSource`, every second. An error answer of a proxy (`502`, `503`) is not: the `EventSource` closes for good, so the page
  opens a new one with its last event id (your route passes it as `afterSequence`, see below). No event is lost in between: they are in the store. Two
  instances, or a rollout that starts the new one first, avoid the gap.
- **A cursor in the URL** is for the first request only. An `EventSource` that reconnects repeats its URL and adds `Last-Event-ID`,
  and `afterSequence` wins over that header, so pass it only when the header is not there:
  `afterSequence: req.headers["last-event-id"] === undefined ? after : undefined`. Else the page gets events a second time.
- **An A2A task that ended meanwhile** has no stream any more: `SubscribeToTask` answers `-32004`, and `GetTask` gives its result.
- **An MCP client** (`@McpEndpoint`) loses its notification stream (`GET`) at the same moment, so a client that is only connected does
  not hold the stop. A tool call that runs is waited for like any other request; one that outlasts `drainTimeout` loses its connection but is not cancelled:
  its run goes on within the limit of `app.close()` (`shutdownTimeout`), and one that is not done by then is handed over to another instance. A session lives in the
  memory of one instance: the client opens a new one elsewhere, as the `404` of the old id tells it to. While the instance stops,
  a new session is refused with `503` (`mcp.instance-stopping`).
- **On a server of your own** `handler.drain()` ends them after `preStopDrainDelay`. A stream asked for after that is opened and ended
  with the hint, so stop listening first.

All of the HTTP part, `preStopDrainDelay` included, takes at most `drainTimeout` (default `seconds(10)`), and
`app.close` then has the whole of its own `shutdownTimeout` (default `seconds(25)`). So the platform's grace
period must be at least the `preStop` hook + `drainTimeout` + `shutdownTimeout` and a margin: 50 s with the
defaults and a 5 s hook. With a shorter one the platform kills the instance inside `app.close`, and its
executions wait for their leases to expire instead of being handed over. A `preStopDrainDelay` that leaves
the requests nothing of `drainTimeout` is a `ConfigError.Option` when the adapter is made.

A mounted handler may be async: its rejection is a `500` told to `onError`, as a throw is. A raw-body webhook
over its `maxBodyBytes` is answered `413` before the upload ends, and its connection is closed.

During a rolling deploy the stopping instance turns `Unhealthy` as soon as `app.close()` (or
SIGTERM) begins, so the orchestrator stops sending it requests while it drains its running
executions ([App → `app.close`](App#appcloseoptions), [Several instances](Several-instances#probes-of-an-instance-300)).

## Stores: `ping()`

Every store contract of #265 — `CostLedgerRepository`, `ExecutionRecordRepository`,
`PausedExecutionRepository`, `ExecutionLeaseRepository`, `ExecutionTreeRepository`,
`RateLimitRepository` — has `abstract ping(): Promise<void>`: one fast round trip that resolves when
the store answers and rejects with why when it does not, never a scan. The in-memory defaults
resolve; the SQLite ones run `SELECT 1` on their connection (a closed connection or an unreadable
file rejects). A project's own implementation adds it — a Redis one `PING`, a SQL one `SELECT 1`.
The checkpoint saver is LangGraph's contract: one with a `ping()` (the in-memory default,
`SqliteCheckpointSaver`) is pinged as part of its storage component; a saver without one is not
probed.

## Testing

`testWith`'s `app` has both probes — also during and after `app.close()`, when an orchestrator still
asks. A dependency is taken down the real way, through its mock; a timeout is reached by moving the
test's clock:

<!-- snippet-context
import { expect } from "vitest";
import { HealthStatus } from "@agboss/core";
import { testWith } from "@agboss/core/testing";
import { CrmClient } from "./crm.js";
declare class ShopApplication {}
-->

```ts
import { seconds } from "@agboss/core/units";

const test = testWith(ShopApplication);

test("an unreachable CRM makes the instance not ready", async ({ app, mockService }) => {
  mockService(CrmClient).ping.mockResolvedValue(false);

  const report = await app.checkReadiness();

  expect(report.status).toBe(HealthStatus.Unhealthy);
  expect(report.components).toContainEqual(
    expect.objectContaining({ name: "crm-health-check", reason: "CRM is unreachable" }),
  );
});

test("a CRM that does not answer within its timeout counts as failed", async ({
  app,
  clock,
  mockService,
}) => {
  mockService(CrmClient).ping.mockImplementation(() => clock.sleep(seconds(5)).then(() => true));
  await app.ready();

  const pending = app.checkReadiness();
  await clock.advance(seconds(3));

  expect((await pending).status).toBe(HealthStatus.Unhealthy); // "timed out after 2 s"
});
```
