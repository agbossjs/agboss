# The AGBoss mesh extension — `https://agboss.dev/a2a/mesh/v1`

A profile extension of A2A v1.0 (spec §4.6): what an AGBoss application adds to a call between two
AGBoss applications — the caller's **call chain** (loop and hop limits), its **budget** and
**deadline** left, and the receiver's **signed run report** of what the call spent. An agent that
does not support it is called without it, and the caller says so (`mesh: false`); nothing of it is
ever assumed. A breaking change takes a new URI. (#809 the client, #810 the server.) Canonical
specification: <https://agboss.dev/a2a/mesh/v1>.

## Declaration — the Agent Card

```json
{
  "uri": "https://agboss.dev/a2a/mesh/v1",
  "required": false,
  "params": { "idempotencyRetention": "PT86400S", "messageIdempotencyRetention": "PT900S" }
}
```

- `params.idempotencyRetention` (ISO 8601 duration of seconds): how long the agent deduplicates a
  `messageId` per caller — the same message resent within it gets the same task. Its presence makes
  the agent an **AGBoss peer** to a client: an ambiguous send may be resent with the same
  `messageId` within it, never to any other agent.
- `params.messageIdempotencyRetention` (#860): how long a skill that answers with a direct
  `Message` (`reply: "message"` in the skills extension) keeps its reply — a resend to it is trusted
  within this only; absent, a client assumes 15 minutes. A direct reply's run report rides
  `message.metadata[uri].report`, as a task's rides `task.metadata[uri].report`.

## Activation

The client sends `A2A-Extensions: https://agboss.dev/a2a/mesh/v1` (and a W3C `traceparent`) with a
`SendMessage`; the agent **echoes** the URI in its answer's `A2A-Extensions` when it activated it. A
client treats a call whose answer does not echo it as one without the mesh.

## The envelope — `message.metadata[uri].envelope`

A compact JWS of type `agboss-mesh`: signed `EdDSA` with the caller's Ed25519 key, or unsecured
(`alg: "none"`, a claim only). Its payload, schema 1:

| Field | |
| --- | --- |
| `issuer` | the calling application |
| `audience` | the receiving application — **required when signed** |
| `tenantId` | the caller's tenant, when the receiver is a peer with `propagateTenant` (#1320): the tenant its `X-AGBoss-Mesh` header signed |
| `origin` | the calling execution: `rootExecutionId`, `executionId`, `parentExecutionId` (a child's), `workflow` (`name`, `version`), `step` (`component`, `idempotencyKey`, and `tool` when a tool called) |
| `callChain` | `[{ application, start, executionId }]`, the first caller first, the caller last |
| `issuedAt`, `expiresIn` | the replay window (`PT60S` by default, `@Mesh({ envelopeTtl })`); the receiver allows `maxClockSkew` (30 s by default) and never more than its own `envelopeTtl` |
| `bodyHash` | `sha256:<hex>` of the RFC 8785 canonical JSON of the `Message` as sent, with `metadata[uri]` removed (and `metadata` when it is then empty) |
| `budget` | `{ remaining: "<USD decimal>", currency: "USD", remainingTokens? }` — what the caller may still spend, in dollars, in tokens (#1318), or both; a caller with token budgets alone sends no `remaining` |
| `deadline` | `{ remaining: "<ISO 8601 duration>" }` — how long the caller still waits |

## The signed request — `X-AGBoss-Mesh`

An AGBoss client with a signing key also signs **every HTTP request** to a peer (#1320): the header is a compact JWS of
type `agboss-mesh-http` over `{ issuer, audience, origin, jti, method, path, bodyHash, issuedAt, expiresIn, tenantId? }`.
The receiver checks it before it reads the envelope: `401` (`mesh.signature-missing`, `mesh.signature-invalid`,
`mesh.peer-unknown`, `mesh.audience-mismatch`, `mesh.envelope-expired`, `mesh.request-mismatch`, `mesh.replayed`), `403`
(`mesh.endpoint-forbidden`, `mesh.tenant-mismatch`) or `503 mesh.replay-check-unavailable`. A request without the header is served only where the
receiver also admits external callers: [A2A → Trusted peers](A2A#trusted-peers--signed-envelopes-398-pr-2).

## The receiver's checks of the envelope, in order, before anything runs

1. The **audience**: addressed to another application → `401 { "code": "mesh.audience-mismatch" }`;
   signed and addressed to none → `401 mesh.audience-missing` — before any signature is looked at.
2. A known issuer's **signature** (`mesh.signature-invalid`), **replay window**
   (`mesh.envelope-expired`) and **body** (`mesh.body-mismatch`), each `401`.
3. The **chain**, on every envelope: the receiver's own `(application, skill)` already in it, or the
   chain as long as its `maxMeshHops` → a `REJECTED` task, nothing run, with
   `status.message.metadata[uri] = { "code": "limit.mesh-loop" | "limit.hops", "details": { "entry",
   "chain", "maxMeshHops"? } }`.
4. Trusted — the authenticated caller (the peer of `X-AGBoss-Mesh`, or the one the authenticator names) is the envelope's verified issuer — its `budget` and
   `deadline` bind the execution, its `origin` is the execution's.

A failed task's stable code is in `status.message.metadata[uri].code`; only the two mesh limits
carry `details`, no other error's facts leave the application.

## The run report — `task.metadata[uri].report`

On a completed task of a trusted caller (and on its stream's last status update): a compact JWS of
type `agboss-mesh-report`, signed by the receiver, payload `{ schema: 1, issuer, executionId (the
task's id), spend: { total, currency: "USD", totalTokens? }, bodyHash (the first message's), issuedAt }`. The
caller verifies it with the issuer's key, its own `bodyHash` and its task's id, and charges
`max(verified spend, contract price)` — once, whichever of its passes reads it — and the reported tokens to its token
budgets.

See [A2A → §6.1](A2A#61-the-mesh-on-the-a2a-v10-listener-810) for the framework's side.
