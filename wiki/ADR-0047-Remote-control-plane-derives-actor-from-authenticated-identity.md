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
4. **Four roles, five capabilities, one lattice, and one grant beside it.**

   | Role       | Capabilities                                            |
   | ---------- | ------------------------------------------------------- |
   | `viewer`   | `read`                                                  |
   | `operator` | `read`, `pause:capability`, `operate`                   |
   | `eraser`   | `read`, `erase`                                         |
   | `admin`    | `read`, `pause:capability`, `operate`, `erase`, `admin` |

   An `eraser` reads and erases and never operates (a data-protection officer cannot steer a thread); `admin` holds all five; roles
   add up. `pause:capability` is what `includePauseIds=true` needs: a `viewer` lists pauses without their ids (`403
control.capability-forbidden` otherwise), because a pause id is a capability token.

   A sixth capability, `override-assignee`, comes with no role, `admin` included. A principal holds it only when its `grants` name it: a
   service token's `grants: ["override-assignee"]`, or an OIDC token whose role claim holds a name of the authenticator's `grantMap`.

5. **The server derives the actor.** Every mutating route takes `actor` from the principal, never from the request body; a client
   that types `--actor` sends it as `X-AGBoss-Expected-Actor` (percent-encoded: a header holds no text outside Latin-1), and a mismatch is `403 control.actor-mismatch` before anything
   runs. The actor passes through #1471's actor guard like a local one. Erasure routes never log or echo a raw actor id.
6. **Tenants are scoped on every route.** A request names a tenant the principal's `allowedTenants` reach, or fails with `403`;
   `allTenants` needs `"all"`.
7. **A pause's change is the operator's, never its owner's.** The routes take no `ownerId`: answering an owner's pause "as its owner" would
   record the end user. An operator answers a pause of the channel's kind; for an owner's, a later decision is needed (an override path in the
   application that records both). The plane passes the application the principal's actor and the tenant: whatever rule the
   application has for a pause's assignees and organisation holds for an operator too, an `admin` included. The one override is
   `anyAssignee: true` in the body. It needs `operate` and `override-assignee` (else `403 control.capability-forbidden`, a dry run's too), and
   both audit entries say `anyAssignee` and whom it passed over, as the pause was assigned when the request was read: the persons by
   keyed pseudonyms of the ids as they are stored (`bypassedAssignees`), because no erasure reaches a log, the groups, the organisation and
   the pause's channel by their ids. When that cannot be read, nothing is changed. The override also passes over the organisation the pause
   names and the one its channel serves, so an operator of another organisation may act with it: `bypassedOrgId` and `bypassedChannel` tell. `anyOrg`, which drops the pause's organisation in a reassignment, and a membership named in a body stay unknown fields, `400`.
8. **A change is audited before it runs, and again when it is over; it does not run unaudited.** A changing route reads and checks its whole
   request first, then writes a `control.audit` entry `attempted`, then asks the application, and writes `outcome` once the answer is sent or
   the client is gone. Both carry the request's id (`x-request-id`), the action, the operator, the tenant the request named, the ids of what
   the change is about and `dryRun`; the outcome adds the status, `succeeded | refused | failed`, the error code, `mayHaveRun`, `aborted` and
   what the change reports of itself (an erasure's status, how many held executions matched and changed). No entry holds
   a body, a reason, an instruction or a pause's id (a capability token: the pause's key instead). A request refused before it was attempted
   leaves the outcome alone; an outcome that cannot be written undoes nothing.
   - **Fail closed.** When the application's log does not take `attempted` — its `Logger` throws, a PII detector fails, or nothing is heard
     for five seconds — the change is refused `503 control.audit-unavailable` and the application is never asked.
   - **Who acted is never masked.** The action, the operator, the request id and the ids of what the change is about are the plane's own
     words and checked keys, so they are written outside the application's PII policies: an e-mail rule would make two operators
     one. Whatever else an entry holds is masked, and an entry whose mask failed was not taken.
   - **An operator's id that is personal data.** A log is out of an erasure's reach (its report says so: `outOfReach.logs`), so an
     erasure of the operator as an actor replaces the id in the stores and not in these entries. Name operators by an id that is
     no personal data (a staff number, the provider's `sub`: `actorIdClaim`), or let the retention of the log's sink end the entries.
   - **The emergency exemption.** `POST /threads/:id/stop`, `/pause` and `/cancel`, and nothing else, run all the same, and their answer
     carries `x-agboss-audit-degraded: true`: a log that is down must not keep an operator from stopping a runaway execution.
   - **What it does not prove.** `Logger.write` is synchronous: a logger that buffers has taken an entry it may still lose. A host ships
     `control.audit` to durable storage; it is a log line, not a tamper-evident store. A request refused before it is routed (`401`, `403`
     of a principal, `429`) leaves no entry: the host's access log has it.
   - **It keeps no id that may be forgotten.** An erasure's entries name the operator, and the owner, thread or actor to forget, by keyed,
     tenant-scoped pseudonyms (`auditKey`, at least 32 bytes; a start warning says when it is left out). An erasure refused before its
     tenant was read names its operator by the pseudonym of the tenant `default`.
   - **`refused` means that nothing was changed.** An answer, an unpause and a cancel run the workflow inside the call, so an error can
     come after the change. Only the errors the application raises before it writes are refusals (a list in `packages/agboss/src/core/made-change.ts`, `RAISED_BEFORE_A_WRITE`: the request, the tenant,
     the owner, a pause that is closed, an execution that is held or has ended); a listed one that comes after the write is
     marked by the call that wrote, and any other error is `500` with `error.mayHaveRun: true`, audited as `failed`. A
     dry run and an export write nothing, so they never say it.
   - A feedback is attributed in these entries only: the record itself has no actor (a structured, anonymisable actor on
     `ExecutionFeedbackEntry` is a store-contract change: #1779, 0.1.5).
9. **Schema migrations are never served.** `agboss db migrate` stays a deployment Job (ADR-0034).

10. **A stranger's tries are counted before they are judged (`rateLimit`).** A try takes a token of its (address, credential) bucket
   and of its address's bucket — ten times the burst — in the same turn, before the authenticator is asked: past either the
   answer is `429` and nothing is verified, so a guess costs and parallel guesses cannot overshoot. A try that is accepted gives
   both back, one the authenticator throws at gives back the credential's only (a library may throw for a bad token; an issuer whose keys the
   built-in authenticator cannot read gives back both), and an (address, credential) pair accepted within five minutes is never counted, so a known caller is not locked
   out by strangers on its address — it has a finite bucket of its own (ten times the burst: what caps its tries in flight), and its
   first refusal charges the credential's and the address's buckets as a stranger's try and evicts the pair, so a revoked credential
   cannot be hammered in parallel for more than that bucket. The credential is the `Authorization` header unless the host names another (`credentialKey`),
   the address the socket's unless the host names the one its trusted proxy sets (`clientAddress`; a start warning says when it
   is left out, and another when an authenticator of the application's own runs with no `credentialKey`). Residual tradeoff: behind a proxy without `clientAddress` the address ceiling is shared by everyone behind it, so a
   flood of guesses can make a _new_ credential wait (a known one still passes); and a credential that was revoked still passes
   the gate for up to five minutes, though the authenticator refuses it each time.

11. **A change takes nothing for granted.** A parameter in the query of a changing route is `400` (it would be ignored, `dryRun` too), and so
    is a field the body does not take. A request that names no tenant passes none on: the application's own gate decides
    (`400 validation.tenant-required` for one of many tenants) and no route fills in `default`. `/erase` always names `selection.tenantId`, and
    exactly one of an owner, a thread and an actor, or the whole tenant with `wholeTenant: true` (`app.eraseData` refuses two selectors as well, and
    an actor's option without an actor); `/holds/lift` and `/cancel` name a selector or `all: true`; an empty selector is `400`; a
    `mode` is one of the two there are, here, in `app.stop` / `app.pause` and in the stores.
12. **A change is not repeated by a client, and one whose answer was lost is of unknown outcome.** There is no idempotency key in 0.1.4
    (a durable `Idempotency-Key` across the stores: #1812, 0.1.5), so a client never retries a changing request on a timeout or a broken
    connection: it says the outcome is unknown and how to read the state. So is that of a change that failed with `mayHaveRun: true`. What a second request does:

    | Change                                                       | Asked twice                                                                         |
    | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
    | thread `stop`, `pause`, `cancel`, `unpause`                  | the same state (the second may be refused); asked late, it acts on what the thread runs then |
    | `holds/lift`, `holds/cancel`                                 | the same state: what was lifted or cancelled is no longer held                      |
    | `erase`, `erase/:job/cancel`                                 | the same state                                                                      |
    | `pauses/:id/answer`                                          | the second is refused: a pause is answered once                                     |
    | `pauses/:id/reassign`, `/timeout`, `snapshots/activate`      | the same state; a relative timeout counts from the second                           |
    | `outbound-calls/:id/settle`                                  | the second is refused: a call is settled once (#1843)                               |
    | `experiments/:id/abort`, `/close`                            | the same state (#1665)                                                              |
    | `experiments/:id/step` with `fromBps`                        | the same state: moves only while the variant still has `fromBps` (#1665)            |
    | `experiments/:id/reweight` (weights only)                    | the same state; adding variants again is refused (`experiment.invalid`)             |
    | `experiments`, `experiments/:id/promote`, `/step` (no `fromBps`) | `create` makes a new experiment; `promote` is refused a second time; `step` moves again |
    | `executions/export`                                          | writes nothing in the application                                                   |
    | thread `steer`, `executions/:id/feedback` | **appends again**: read the history before asking twice                 |

## Consequences

- An operator needs a URL and a token, no database credentials and no project files; the CLI's `--remote` and `agboss mcp-cli`
  are clients of the same routes.
- Roles and tenants come from the identity provider (claims, `roleMap`), so an access review is the provider's.
- A custom authenticator (`@ControlPlaneAuthenticator`) is held to the same answer type and the same admission of a principal.
