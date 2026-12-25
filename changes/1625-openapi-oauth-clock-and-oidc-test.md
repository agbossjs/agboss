---
section: Fixed
issue: 1625
---

**Generated OpenAPI OAuth 2 clients inject `Clock`, refuse token redirects, and `oidc-port` tests compile** (#1625):
generated OAuth 2 client-credentials services now take `Clock` in their constructor (direct callers constructing the
generated service class must pass `Clock`) to cache and expire tokens instead of calling `Date.now()`, and send
`redirect: "error"` on the token request. Generated `oidc-port` service tests now pass `services: [StubTokens]` to
`testService` so `tsc` and `vitest` succeed once the workflow provides its token port implementation. `mcp-cli`
timeout and stop messages now say "with its process group".
