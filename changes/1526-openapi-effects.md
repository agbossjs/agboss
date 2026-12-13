---
section: Changed
issue: 1526
---

**`agboss generate openapi` writes code that passes the 0.1.2 effect, timeout and test gates** (#1526):
the client is one `@AllowAmbientEffects @Injectable({ effect: "writes-external", injectAs })` class
served through up to three abstract ports — `<Name>ApiReadPort` (`reads`), `<Name>ApiIdempotentWritePort`
(`writes-idempotent`) and `<Name>ApiExternalWritePort` (`writes-external`) — and each tool injects the one
port its method needs, with `timeout: seconds(30)`. `GET` / `HEAD` / `OPTIONS` are `effect: "read-only"`;
`PUT` / `DELETE` are `effect: "idempotent"` behind `Idempotency.fenced`; a `POST` / `PATCH` whose operation
declares an `Idempotency-Key` / `X-Idempotency-Key` header (or the new `--idempotency-header <Name>`) is
`effect: "idempotent"` behind `Idempotency.sendOnce` with `OutboundRecovery.replayWithin(hours(24))` and the
step's `call.idempotencyKey` as the header; any other write is `effect: "at-least-once"` with a `reason` and a
commented upgrade to `sendOnce` + `OutboundRecovery.permanentLookup`. A bare write is never called
idempotent. The document's global `security` (`http` bearer / basic, `apiKey` in a header or the query)
becomes a `secret("<NAME>_API_KEY")` key of the application's `defineEnv` (`src/config/app.env.ts`), read by
the client. The generator also writes the client's service test beside each tool's test. Re-generate an
earlier client with `--force`. No other migration.
