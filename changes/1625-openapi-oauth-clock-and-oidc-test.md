---
section: Fixed
issue: 1625
---

**Generated OpenAPI OAuth 2 clients inject `Clock` and `oidc-port` tests compile** (#1625): generated OAuth 2
client-credentials services now cache and expire tokens against the injected `Clock` instead of `Date.now()`, leaving
`redirect: "error"` scoped to AWS SigV4. Generated `oidc-port` service tests now pass `services: [StubTokens]` to
`testService` so `tsc` and `vitest` succeed once the workflow provides its token port implementation. `mcp-cli`
timeout and stop messages now say "with its process group". No migration.
