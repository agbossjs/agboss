---
section: Added
issue: 1617
---

**`@agboss/core/http`, a cloud HTTP runtime with no dependency** (#1617): `serveAppHttp(app, options)`, `createAppHttpHandler` and
`createAppFetchHandler` serve `/livez` and `/readyz` (and `/health/live`, `/health/ready`) of the application's health — `/readyz` is `503`
while the instance is busy at `maxConcurrentSteps`, unless `readyWhenBusy` —, the `@A2AEndpoint`s and `@McpEndpoint`s of `endpoints`, the
webhooks of `@Channel`s in both shapes (a node `(req, res)` handler or a raw-body one, with their `settled()`), custom `routes` and the
`controlPlane` mount (`/control/v1`) of the remote control plane. Two mounts that take one path are a `ConfigError.Option` before anything
listens. `close()` and `SIGTERM` flip `/readyz` to `503` at once, wait `preStopDrainDelay`, close the idle connections, await the requests in
flight and every `settled()`, then `app.close()` with its own shutdown timeout.
