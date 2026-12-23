---
section: Added
issue: 1626
---

**The remote control plane's listener and read routes** (#1626, ADR-0047, part 2 of 4): `controlPlaneHttpListener(app, { authenticator })`
serves `/control/v1` on any `node:http` server, beside `a2aHttpListener` and `mcpHttpListener`. It has no anonymous mode — a request
no authenticator vouches for is `401` before anything is routed — and every route asks its capability and the tenant the caller
may act in. `@ControlPlaneAuthenticator` lets an application write its own authenticator; `X-AGBoss-Expected-Actor` is refused with
`403 control.actor-mismatch` when it is not the authenticated principal; `rateLimit` adds a per-caller token bucket on the `Clock`.
The reads: `health`, `pauses` (a pause's id only for a caller with the `pause:capability`), a thread's history, `holds`, `executions`
(compact on request), their stats, pending outbound calls, one execution with its audit log, outbound calls and server-sent stream,
and `snapshots`.
A request target that is not a plain path (`//`, a dot segment, an absolute URL) is `400 control.target-invalid` before anything is
asked, every JSON answer is `Cache-Control: no-store`, a try the authenticator could not judge costs the caller nothing, and
`OidcJwtControlPlaneAuthenticator` refuses a `clockTolerance` over 5 minutes and a `jwksCacheTtl` over 24 hours (`Infinity` among them).
