# ADR-0047: The remote control plane derives the actor from the authenticated identity

Status: accepted (#1626; epic #1609). Builds on ADR-0034 (runtime pods hold no DDL grants), #1316 (`@HttpAuthenticator`) and #1471
(the actor guard of the erasure rewrite table).

## Context

The operational commands (`pauses`, `threads`, `holds`, `steer`, `executions`, `erase`, `health`, `snapshots`) ran only where the
application's stores were reachable: an operator's laptop or a coding agent's container needed the database credentials of
production. That bypasses every control the framework has — the capability token behind `includePauseIds`, the tenant scope, the
operator's attribution (`PauseActor`) and the actor guard of #1471 — and a private subnet makes it impossible anyway.

## Decision

1. **A remote control plane is an opt-in HTTP listener with no anonymous mode.** `controlPlaneHttpListener(app, options)` serves
   `/control/v1`; an application that does not start it exposes no route. Its `authenticator` is required — there is no
   `allowAnonymous` — and a request no authenticator vouches for is `401` with a `WWW-Authenticate` challenge, run by nothing.
2. **Authentication yields a `ControlPlanePrincipal`**: the verified `actor` (a `PauseActor` whose id and organisation pass
   `keyTextRuleOf`), a set of roles and the tenants it may act in (`"all"` or an explicit, non-empty set). An answer is built only
   by `ControlPlaneAuthResult.authenticated(…) | unauthenticated(…) | forbidden(…)`, branded and frozen like #1316's; a principal
   with no role, no tenant or an actor that is no key is refused when the answer is built (`[control.principal-invalid]`), so a
   buggy authenticator fails closed.
3. **Two built-in authenticators, no dependency.** `OidcJwtControlPlaneAuthenticator` verifies `Authorization: Bearer <jwt>`
   against the issuer's JWKS with `node:crypto`: RS256/384/512, PS256, ES256/384 and EdDSA only (`none` and `HS*` are not in the
   algorithm table; a `crit` header is refused), `iss`, `aud`, a required `exp`, `nbf`, a clock tolerance read on the application's
   `Clock`, a token of at most 16 KB, a JWKS over `https` (`http` only to loopback), an RSA key of at least 2048 bits. The keys are
   cached for `jwksCacheTtl`; an unknown `kid` renews them at most once in ten seconds; an issuer that cannot be read is an error
   (`500`), never a verdict. `StaticBearerControlPlaneAuthenticator` hashes the presented token and compares the digest with the
   digest of every configured service token with `timingSafeEqual`, all of them, whatever matches.
   Every refusal of a credential says the same thing (`the credentials are not valid`): the caller learns nothing of the token, its
   claims or the key it named, and nothing of it reaches a log.
4. **Four roles, five capabilities, one lattice.**

   | Role       | Capabilities                                            |
   | ---------- | ------------------------------------------------------- |
   | `viewer`   | `read`                                                  |
   | `operator` | `read`, `pause:capability`, `operate`                   |
   | `eraser`   | `read`, `erase`                                         |
   | `admin`    | `read`, `pause:capability`, `operate`, `erase`, `admin` |

   An `eraser` reads and erases and never operates (a data-protection officer cannot steer a thread); `admin` holds all; roles
   add up. `pause:capability` is what `includePauseIds=true` needs: a `viewer` lists pauses without their ids (`403
control.capability-forbidden` otherwise), because a pause id is a capability token.

5. **The server derives the actor.** Every mutating route takes `actor` from the principal, never from the request body; a client
   that types `--actor` sends it as `X-AGBoss-Expected-Actor`, and a mismatch is `403 control.actor-mismatch` before anything
   runs. The actor passes through #1471's actor guard like a local one. Erasure routes never log or echo a raw actor id.
6. **Tenants are scoped on every route.** A request names a tenant the principal's `allowedTenants` reach, or fails with `403`;
   `allTenants` needs `"all"`.
7. **A pause's change is the operator's, never its owner's.** The routes take no `ownerId`: answering an owner's pause "as its owner" would
   record the end user. An operator answers a pause of the channel's kind; for an owner's, a later decision is needed (an override path in the
   application that records both).
8. **The audit is complete and keeps no id that may be forgotten.** One `control.audit` entry per change when the request is over — answered or cut
   off (`aborted`), a stream that failed after its first line `failed` — and an erasure names the operator by a keyed, tenant-scoped pseudonym.
   A host ships `control.audit` to durable storage: it is a log line, not a tamper-evident store. A feedback is attributed in this entry only:
   the record itself has no actor (a structured, anonymisable actor on `ExecutionFeedbackEntry` is a store-contract change: #1779, 0.1.5).
9. **Schema migrations are never served.** `agboss db migrate` stays a deployment Job (ADR-0034).

10. **A stranger's tries are counted before they are judged (`rateLimit`).** A try takes a token of its (address, credential) bucket
   and of its address's bucket — ten times the burst — in the same turn, before the authenticator is asked: past either the
   answer is `429` and nothing is verified, so a guess costs and parallel guesses cannot overshoot. A try that is accepted gives
   both back, and an (address, credential) pair accepted within five minutes is never counted, so a known caller is not locked
   out by strangers on its address — it has a finite bucket of its own (ten times the burst: what caps its tries in flight), and its
   first refusal charges the credential's and the address's buckets as a stranger's try and evicts the pair, so a revoked credential
   cannot be hammered in parallel for more than that bucket. The credential is the `Authorization` header unless the host names another (`credentialKey`),
   the address the socket's unless the host names the one its trusted proxy sets (`clientAddress`; a start warning says when it
   is left out, and another when an authenticator of the application's own runs with no `credentialKey`). Residual tradeoff: behind a proxy without `clientAddress` the address ceiling is shared by everyone behind it, so a
   flood of guesses can make a _new_ credential wait (a known one still passes); and a credential that was revoked still passes
   the gate for up to five minutes, though the authenticator refuses it each time.

## Consequences

- An operator needs a URL and a token, no database credentials and no project files; the CLI's `--remote` and `agboss mcp-cli`
  are clients of the same routes.
- Roles and tenants come from the identity provider (claims, `roleMap`), so an access review is the provider's.
- A custom authenticator (`@ControlPlaneAuthenticator`) is held to the same answer type and the same admission of a principal.
