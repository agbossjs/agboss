---
section: Added
issue: 1617
---

**`@agboss/core/http`, a cloud HTTP runtime with no dependency** (#1617): `serveAppHttp(app, options)`, `createAppHttpHandler` and
`createAppFetchHandler` serve `/livez` and `/readyz` (and `/health/live`, `/health/ready`) of the application's health — `/readyz` is `503`
while the instance is busy at `maxConcurrentSteps`, unless `readyWhenBusy` —, the `@A2AEndpoint`s and `@McpEndpoint`s of `endpoints`, the
webhooks of `@Channel`s (`{ kind: "raw-body", handle }` with the body read (`body`, and `rawBody` byte for byte), or `{ kind: "node-http", handle }`, with their `settled()`), custom `routes` and the
`controlPlane` mount (`/control/v1`) of the remote control plane. Two mounts that take one path are a `ConfigError.Option` before anything
listens. `close()` and `SIGTERM` flip `/readyz` to `503` at once, wait `preStopDrainDelay`, close the idle connections, await the requests in
flight and every `settled()` — all of it at most `drainTimeout` (`seconds(10)`), then what is open is cut, which the log (`http.drain-cut-short`) and the exit
code `1` say —, then `app.close()` with its own whole shutdown timeout. The framework's own resumable streams (`writeExecutionSse`, `executionSseResponse`, A2A streaming) are ended with a retry hint as the server stops listening and do not count as cut; the notification stream of a connected MCP client ends then too, while a tool call it waits for goes on. The process stays alive for all of it, and an answer still on its way to a slow client is not cut before the deadline. A second signal cuts the wait and interrupts the running steps at once.

The probes answer the verdict alone (`status`, `isAlive`, `isBusy`, `isReady`); `detailedHealthPath` serves the whole report on a path the host chooses. A request is routed on the literal path of its target (before `?`): a target that is no path, or that the URL parser would resolve to another (`/a/../livez`, `//host/x`), is `400`. A fetch `Request`'s body is pulled as the listener reads it, and a response the caller does not read holds the listener's writes back. An async handler that
rejects is a `500` told to `onError`; a raw-body webhook over its bound is `413` before the upload ends; a `1xx`, a `Transfer-Encoding` the listener sets and
a request body read after the answer come through `fetch` right.
