# Context and Authorization

An execution has two kinds of data: the **state** it works on (the path scope, persisted by the
checkpointer — it survives steps, pauses and the next execution of the thread) and the **execution
context** — which execution and which step is running, and who the thread belongs to. Domain data
always come through a node's `input`; the context carries identity and execution metadata only.

## The levels (#261)

The contexts form one hierarchy, like Spring's `ApplicationContext`; each level links up, and a
component takes the one object of its level and reaches everything above through it:

```
ApplicationContext        the application: name, version, instanceId, startedAt, profiles, host
└── TenantContext         the organization: tenantId, weight + the project's own fields (units, plan, …)
    └── ExecutionContext  one execution: executionId, threadId, ownerId, tenant, signal, workflow, the tree, step
        └── step          component, nodeId, visitNumber, idempotencyKey, callId, itemIndex, copyNumber
```

Exactly three context tokens exist, each its type and its DI token: `deps: [ApplicationContext]`,
`deps: [TenantContext]`, `deps: [ExecutionContext]` (or the project's subclass of a level, below).

- **`ApplicationContext`** — an immutable description of the running instance, one object, made by
  the framework at start: `name`, `version` (`@Application`), `instanceId` (the holder of its
  leases, [Several instances](Several-instances)), `startedAt` (the framework's clock),
  `profiles` (`["prod"]`, the [profiles](Configuration#profiles-srcconfig-1318) the instance runs with)
  and `host` (`hostname`, `pid`, `platform`, `runtimeVersion`). It is
  readable at any time: startup services, observers, budgets. It carries no settings: those are the
  application's `defineEnv`, read with `deps: [appEnv]` ([Environments](Environments)).
- **`TenantContext`** — the organization the execution works for: `tenantId` (`"default"` when the
  execution names none), `weight` (a positive integer, default 1 — its share of a model provider's
  slots under `QueueBalancingStrategy.TenantWeighted`, #266) and the project's own fields;
  `tenantContext.application` links up.
- **`ExecutionContext`** (#280) — one execution, `executionContext.tenant` and through it
  `executionContext.tenant.application`: the same objects, not copies.

`TenantContext` and `ExecutionContext` read the current execution on every access; read outside
one they throw `ExecutionContextUnavailableError` (below) — `ApplicationContext` never does.

## `ExecutionContext` (#280)

`ExecutionContext` is the one context of an execution. Any component — a tool, an action, a judge,
a service — takes it through its constructor, like every other dependency: `deps: [ExecutionContext]`
and a constructor parameter named `executionContext`. There is no `ctx` parameter anywhere: tools,
actions and judges get only their input.

| Field                     | What                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `executionId`             | unique per execution, the same after a resume (`ExecutionOutput.executionId`)                  |
| `threadId`                | the conversation (`ExecutionOutput.threadId`)                                            |
| `ownerId`                 | from `execute(…, { ownerId })`: who the thread belongs to; `undefined` for an open thread |
| `tenant`                  | the execution's `TenantContext` (the declared subclass); `tenant.application` above it    |
| `signal`                  | aborted by `app.cancel(threadId)` or the caller's `signal`; in a tool call also at the tool's `timeout` |
| `workflow`                | `{ type, name, version, startedVersion, configHash }` — the `@Workflow` class, its name, versions, its fingerprint (#268 S93) |
| `step`                    | the step running now (below) — different in each parallel branch and each tool call      |
| `parent`, `root`, `depth` | the execution tree (#263): the launching execution (`undefined` at the root), the root (`this` there), the level from 1 |
| `application`            | the `ApplicationContext`, the same as `tenant.application`                               |
| `handledError`           | on an `.onError` side path: the failure it took in; else `undefined`                     |
| `origin`                 | for a request of a verified mesh peer: the calling application and execution; else `undefined` |
| `isShadowExperiment`     | `true` in a shadow run of an online experiment                                           |
| `onInterrupted(cleanup)` | registers a cleanup that runs only when the step or tool call is interrupted             |
| `executionOf(W)`          | the nearest execution of workflow `W` in the chain (this one included), else `undefined` |
| `itemIndex`               | the index of a child launched per item (#263); `undefined` otherwise                     |

`step`: `component` (`{ type, name, kind, promptHash, schemaHash }` — the join keys of
[Observability](Observability#join-keys)), `nodeId` (the node's id in `result.path` and traces —
`critic-agent#2` for the second copy of a repeated target of a launch),
`visitNumber` (the pass through this node, from 1 — the counter `maxVisits` checks), `callId` (the
model's tool-call id while a tool call runs, else `undefined`), `itemIndex` (per-item launches,
#273), `copyNumber` (from 1, #273), `toolLoopIteration` (an agent's model call in the visit, from 1,
during it and its move's tool calls), `validationAttempts` (the step's answers and tool arguments
that failed validation so far) and `idempotencyKey`:

```
${executionId}:${nodeId}:${visitNumber}[:${itemIndex}][:${callId}]
```

In a step `signal` is the execution's; in a tool call's frame it is the call's own —
`AbortSignal.any` of the execution's signal and a timer of the tool's `timeout`, cleared when the
call ends (S45) — so a request passed that signal stops on a cancel and on the call's timeout.

One key per operation: every pass of a cycle, every item and every tool call has its own; a retry,
a judge's retry and a resume keep it, so an external service recognises the repeat. Pass it to the
service's own idempotency key ([Cancellation and idempotency](Saga-And-Cancellation)).

The injected object is not a snapshot: every read gives the current execution and step (one
`AsyncLocalStorage` frame per node visit and per tool call, closed when it ends), so it is safe in an
app-scoped component and in parallel branches. It is read-only and holds no input, no metadata and
no access to the container.

- **Outside an execution** — in a constructor at application start — a read throws
  `ExecutionContextUnavailableError` (`code: "context.unavailable"`), naming the class and the field
  it read: `AuditService read executionContext.executionId outside an execution. Read it inside a
method called during an execution, or take ApplicationContext.` (`tenantContext.units` for the
  tenant level). Injecting it is always allowed; only reading it fails, never with `undefined`.
- **After its step ended** — a forgotten promise reading it once the tool call or the step returned —
  it throws the same error naming the ended step: `the execution context was read after its step
ended (payment-agent:1 tool call call_7f3a in execution 4f1c…)`. A tool call's frame closes while
  its agent goes on; a read never falls back to the agent's frame. What code already took out of the
  context (the `step` object, the `signal`) keeps working.

## The project's levels: subclasses

The levels are fixed (application → tenant → execution → step); the project extends the tenant and
the execution level by **subclassing** them, with DTO field decorators (`@agboss/core/dto`), and declares
the subclasses once, `@Application({ tenantContext, executionContext })` — workflows declare none.
How an organization is structured inside (clinics → units → wards) is data in the tenant
subclass, nested with `@List` / `@Nested`, not new framework levels.

- Fields of a context take **no `prompt`**: no model reads a context, the field's name is its
  meaning — a `prompt` fails assembly, `[context.prompt-unused] ClinicTenantContext.units has a
prompt — no model reads a context; remove it`. A field without a decorator fails it too
  (`dto.undecorated-field`).
- A component injects the subclass as its token (`deps: [ClinicExecutionContext]`, a parameter
  named after its type); the base token (`deps: [ExecutionContext]`) gives the same subclass's
  object. A subclass the application does not declare → `[context.not-declared] … — @Application({
executionContext: ClinicExecutionContext })`.
- `agboss check` types a declared execution subclass's `tenant` as the declared tenant subclass,
  so `this.clinicExecutionContext.tenant.units` is typed.
- **Identity, never secrets:** the levels hold who we interact with (ids, roles, licence numbers),
  never access tokens, passwords or API keys. Identity that must not reach a model, a log or a trace
  is marked `sensitive: PiiAction.…` (#120 — a masking action only: `mask()`,
  `mask(…)`, `tokenize()`; `block` does not compile there): its value is
  masked wherever it appears in what a model reads, and the context fields in a trace of the state
  are masked too ([Guards → PII policies](Guards#pii-policies)); a service gets a secret from the identity when it needs one
  (`credentialService.tokenFor(clinicianId)`), so it is never checkpointed, never inherited and
  never stale after a pause.

```ts file=clinic.context.ts
import { ExecutionContext, Injectable, PiiAction, TenantContext } from "@agboss/core";
import { List, Nested, Text } from "@agboss/core/dto";

export class UnitDto {
  @Text()
  unitId!: string;

  @Text()
  name!: string;
}

export class ClinicianDto {
  @Text({ sensitive: PiiAction.tokenize() }) // the model sees <clinician-id:…>
  clinicianId!: string;
}

// config/context.config.ts — the project's tenant level
export class ClinicTenantContext extends TenantContext {
  @List(UnitDto)
  units!: UnitDto[];
}

// the project's execution level: who talks now
export class ClinicExecutionContext extends ExecutionContext {
  @Nested(ClinicianDto)
  clinician!: ClinicianDto;

  @Text()
  unitId!: string;
}

// the organization's level
@Injectable({ deps: [ClinicTenantContext] })
export class UnitDirectoryService {
  constructor(private readonly clinicTenantContext: ClinicTenantContext) {}

  unitName(unitId: string): string {
    const unit = this.clinicTenantContext.units.find((candidate) => candidate.unitId === unitId);
    return unit?.name ?? unitId;
  }
}
```

### The values, per execution

`app.execute(Start, input, { threadId, ownerId, tenant: { … }, execution: { … } })` — `tenant` and
`execution` are `ContextValues<T>` of the declared subclasses: their data fields only, without the
links up and without what the framework fills (`executionId`, the tree, `step`); a tenant's
`tenantId` and `weight` are optional. A project's loader returns them:
`async contextOf(tenantId: string): Promise<ContextValues<ClinicTenantContext>>` — where the data
come from is the project's choice; the framework loads nothing.

- Typed per start by the generated `.agboss/types.d.ts`: with declared subclasses their values are
  required; with nothing declared `tenant: { tenantId?, weight? }` is optional (omitted → the
  tenant `"default"`) and passing `execution` does not compile.
- Validated by the field decorators before the first step: invalid → the execution is rejected
  with `validation.dto-invalid` and `onExecutionRejected`; the message names the field, never the value
  (`invalid ClinicTenantContext: units[0].unitId: …`).
- Frozen for the whole execution, kept in its checkpoint: a resume — `app.resume({ pauseId,
  decision }, { tenantId, ownerId | actor })` ([Pauses](Pauses)) — runs on the values it
  started with, and takes only the tenant's id (a plan changed meanwhile applies from the next
  execution). Child executions (#263) inherit them.

### A thread belongs to its tenant

The key of a thread is `tenantId` + `threadId`: another tenant's thread does not exist for the
caller — `execute(…, { threadId })` and `app.cancel(threadId, { tenantId })` throw
`ExecutionError.UnknownThread` (with no hint that the id is taken elsewhere), `app.resume` of one of its pauses
finds none (`PauseError.UnknownPause`, as for an id that never existed; a pause that is closed is
`PauseError.Closed` with its `reason`, and `NotPausedError` is only for the thread-level paths). Inside the tenant `ownerId` stays the access key (`ExecutionError.ThreadOwnerMismatch`).
Every record the framework stores carries `tenantId` — the execution records, the paused
executions, the leases and the tree keys — and so does what it sends: a run's LangGraph `metadata`
(`tenantId`, `executionId`, `rootExecutionId`, `threadId`, `workflowName`, `workflowVersion`) and
`tags` (`tenant:<id>`, the workflow), and the Langfuse trace (tag `tenant:<id>`, metadata
`tenantId`), so traces filter by organization.

## Authorization in a tool

A thread created with an `ownerId` belongs to it: `execute` on that thread, `resume` and `cancel` with
another owner (or none) throw `ExecutionError.ThreadOwnerMismatch` (`execution.thread-owner-mismatch`) before anything runs or is
read. Inside the execution a tool reads the owner as `executionContext.ownerId` and asks a service
what that owner may do — the context holds identity, never permissions or secrets.

```ts file=roles.service.ts
import { Injectable } from "@agboss/core";

/** Who may read what: the project's own store of roles. */
@Injectable()
export class RoleService {
  isAdmin(ownerId: string | undefined): Promise<boolean> {
    return Promise.resolve(ownerId === "usr_admin");
  }
}
```

```ts file=secure-data.tool.ts
import { ExecutionContext, Tool } from "@agboss/core";
import { Text } from "@agboss/core/dto";
import { RoleService } from "./roles.service.js";

export class SecureQuery {
  @Text({ prompt: "what to look up" }) query!: string;
}
export class SecureData {
  @Text() text!: string;
}

@Tool({
  name: "secure-data-tool",
  description: "Retrieves sensitive data; admins only",
  effect: "read-only",
  input: SecureQuery,
  output: SecureData,
  deps: [ExecutionContext, RoleService],
})
export class SecureDataTool {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly roleService: RoleService,
  ) {}

  async execute({ query }: SecureQuery): Promise<SecureData> {
    if (!(await this.roleService.isAdmin(this.executionContext.ownerId))) {
      return { text: "Access denied." };
    }
    return { text: `results for ${query} (key ${this.executionContext.step.idempotencyKey})` };
  }
}
```

A tool error or a denied call reaches the model as the call's result; the loop continues
([Agents](Agents)).

<!--
```ts file=data.workflow.ts
import { inline, Agent, Workflow, WorkflowFinish, WorkflowStart, onStart, toAgent, toFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { RoleService } from "./roles.service.js";
import { SecureDataTool } from "./secure-data.tool.js";
@WorkflowStart({ name: "data-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class DataWorkflowStart {}
@WorkflowFinish({ name: "data-workflow-finish", description: "The answer", output: WorkflowFinishTextDto })
export class DataWorkflowFinish {}
@Agent({ name: "data-agent", description: "Looks data up", prompt: inline("Look it up."), model: "moonshotai/kimi-k2.6", tools: [SecureDataTool] })
export class DataAgent {}
@Workflow({
  name: "data-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  providers: [RoleService],
  flow: [
    onStart(DataWorkflowStart)
      .toAgent(DataAgent)
      .toFinish(DataWorkflowFinish),
  ],
})
export class DataWorkflow {}
```
-->

### Passing it in

<!-- snippet-context
import type { App } from "@agboss/core";
import { DataWorkflowStart } from "./data.workflow.js";
declare const app: App;
declare const userId: string;
-->

```ts
const result = await app.execute(
  DataWorkflowStart,
  { text: "Process my confidential data" },
  {
    ownerId: userId, // the thread belongs to this user: executionContext.ownerId
    tenant: { tenantId: "acme" }, // the organization: executionContext.tenant.tenantId
  },
);
```

There is no untyped `metadata` or `executionContext` option (#261 PR 6): what a channel, a guardrail
or any other component needs of the execution it reads through its injected `ExecutionContext`
(the tenant, the owner, the project's own fields — `deps: [ExecutionContext]`; a channel's request
is made inside the paused step). An MCP session takes the values from its authenticated caller —
`connectMcp(app, { endpoint: Mcp, transport, session: { tenant, execution, ownerId } })` (`McpSessionOptions`,
`@agboss/core/mcp`) — and so does an A2A call: `a2aHttpListener(app, { endpoint, authenticator, publicUrl })` asks
the host's **`@HttpAuthenticator`** (a class in `services`) for every request, with its
operation and task decoded from its body and nothing of it run before —
`HttpAuthResult.authenticated({ tenant, ownerId, execution })`
(a declared `TenantContext`'s values are required when the request runs), or `.unauthenticated(…)` / `.forbidden(…)`: a
real `401` / `403`, nothing run, never the default tenant (#387, #808,
[A2A](A2A#1-who-calls--the-http-authenticator)). A
resume through either takes the tenant's id; an A2A `CancelTask` cancels only the caller's own task.

Tool arguments a channel shows (and `ExecutionOutput.pending[i].input`) have the input DTO's `sensitive`
fields through their action — `mask(…)` as written, a token or a kind as `<field-name>`
(#120); the tool itself still gets them whole.

## In unit tests

A component created without the container takes `testExecutionContext({ … })` from
`@agboss/core/testing` — a frozen `ExecutionContext` readable at any time, with defaults for what is not
given ([Testing](Testing)); `{ tenantContext, tenant, executionContext, execution, application: {
profiles } }` set the levels, checked like at `execute`:

<!-- snippet-context
import { testUnit } from "@agboss/core/testing";
import { SecureDataTool } from "./secure-data.tool.js";
-->

```ts
const run = testUnit(SecureDataTool, { execution: { ownerId: "usr_admin" } });
const answer = await run({ query: "salaries" });
```

<!-- snippet-context
import { testExecutionContext } from "@agboss/core/testing";
import { ClinicTenantContext, UnitDirectoryService } from "./clinic.context.js";
-->

```ts
const { tenant } = testExecutionContext({
  tenantContext: ClinicTenantContext,
  tenant: { tenantId: "haifa-clinic", units: [{ unitId: "icu", name: "Intensive care" }] },
});
const unitName: string = new UnitDirectoryService(tenant).unitName("icu"); // "Intensive care"
```

## Who may operate an application remotely (#1626)

The remote control plane (`/control/v1`, [ADR-0047](ADR-0047-Remote-control-plane-derives-actor-from-authenticated-identity)) has no
anonymous mode: every request is judged by an authenticator that answers with a `ControlPlanePrincipal` — the verified operator
(`PauseActor`), its roles and the tenants it may act in. The two built-in ones read `Authorization: Bearer …` and need no
dependency.

<!-- snippet-context
import { OidcJwtControlPlaneAuthenticator, StaticBearerControlPlaneAuthenticator, secret } from "@agboss/core";
-->

```ts
// an identity provider's access tokens: keys from its JWKS, roles and tenants from the token's claims
const oidc = new OidcJwtControlPlaneAuthenticator({
  issuer: "https://login.acme.example/",
  audience: "agboss-control",
  jwksUri: "https://login.acme.example/.well-known/jwks.json",
  rolesClaim: "groups",
  roleMap: { "agboss-sre": "operator", "agboss-dpo": "eraser", "agboss-root": "admin" },
  tenantsClaim: "tenants", // "*" or a list of tenant ids
});

// service tokens from the environment, each one fixed principal
const service = new StaticBearerControlPlaneAuthenticator({
  tokens: [
    {
      token: secret("OPS_BOT_TOKEN"),
      actor: { id: "ops-bot", orgId: "acme" },
      roles: ["viewer"],
      // grants: ["override-assignee"]: what no role gives, by name
      allowedTenants: ["acme"],
    },
  ],
});
```

The roles add up capabilities: a `viewer` reads (pauses without their ids); an `operator` also answers pauses, steers threads, lifts
holds and sees pause ids; an `eraser` reads and erases and never operates; an `admin` holds all of them. No role lets
an operator act on a pause that is assigned to somebody else, or is another organisation's: that is `override-assignee`, given by name beside a role — `grants` of a service
token or of your own authenticator's principal, `grantMap: { "agboss-pause-override": "override-assignee" }` of the OIDC one, which reads the role claim. A token that names no
role or no tenant is `403`; one that is not valid is `401` with one answer for every cause, so a prober learns nothing of the
token. An OIDC token is checked for `iss`, `aud`, `exp` (required), `nbf`, within `clockTolerance` (30 s, at most 5 minutes) on the application's clock;
only asymmetric algorithms verify (RS256/384/512, PS256, ES256/384, EdDSA). The issuer's keys are cached for 15 minutes (`jwksCacheTtl`, at most 24 hours) and renewed
at most once in ten seconds when a token names a key they do not hold; an issuer that cannot be read answers `500`, not `401`.

The OIDC authenticator's other options:

| Option                  | What it does                                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roleMap`               | the issuer's role names as control-plane roles. **Required**, unless `trustRawRoleNames: true`; the two exclude each other (`[control.oidc-invalid]` at the start)                          |
| `trustRawRoleNames`     | `true` reads the role claim's own values (`"admin"`, `"operator"`, …) as control-plane roles: in a shared identity provider a generic name is often granted for other reasons              |
| `authorizedParty`       | the `azp` claim a token must have (the client it was issued to). **Not checked when left out**                                                                                             |
| `tokenType`             | the `typ` header a token must have (`"at+jwt"`, RFC 9068), compared without case. **Not checked when left out**                                                                           |
| `actorIdClaim`          | the claim of the actor's id; default `"sub"`                                                                                                                                              |
| `orgIdClaim`            | the claim of the actor's `orgId`; none by default                                                                                                                                         |
| `defaultAllowedTenants` | `"all"` or a list: the tenants of a token whose tenants claim is absent; with neither, such a token is `403`                                                                              |

With `rateLimit`, two options of `controlPlaneHttpListener` say what a try is counted against: `clientAddress(req)`
(default: the socket's address — behind a proxy every caller shares it) and `credentialKey(req)` (default: the
`Authorization` header — an authenticator of your own that reads another field must name it). The listener warns at
the start when a default may be wrong.

### Serving it

`controlPlaneHttpListener(app, { authenticator })` is the listener: a `(req, res)` function for any `node:http` server, serving only
paths under its `base` (`/control/v1`). The application serves nothing of the control plane until it is mounted, and it cannot be
mounted without an authenticator. Every request is authenticated before it is routed — a stranger gets `401` even for a route
that does not exist — then the route's capability and tenant are checked, then it runs.

<!-- snippet-context
import { createServer } from "node:http";
import { controlPlaneHttpListener, StaticBearerControlPlaneAuthenticator, secret, type AnyTenantApp } from "@agboss/core";
declare const app: AnyTenantApp;
-->

```ts
const server = createServer(
  controlPlaneHttpListener(app, {
    authenticator: new StaticBearerControlPlaneAuthenticator({
      tokens: [
        { token: secret("OPS_BOT_TOKEN"), actor: { id: "ops-bot" }, roles: ["viewer"], allowedTenants: "all" },
      ],
    }),
    rateLimit: { burst: 20, perSecond: 5 }, // per caller; none by default
  }),
);
```

An application's own authenticator is a `@ControlPlaneAuthenticator()` class listed in `@Application({ services })` and named by the
listener's `authenticator`; its `authenticate(request)` answers with `ControlPlaneAuthResult.authenticated({ actor, roles, grants?, allowedTenants })`,
`.unauthenticated(reason)` or `.forbidden(reason)`. Answer `.unauthenticated(…)` for a bad credential, also when your token library throws for
one: an `authenticate` that throws is `500`, told to `onError`, and with `rateLimit` it counts against the caller's address all the same.

The routes read (every role): `GET /health?probe=readiness|liveness`, `/pauses` (`includePauseIds=true` and `pauseId=` need an
`operator` or `admin`: a pause's id is the right to answer it), `/threads/:id/history`, `/holds`, `/schedules`, `/executions` (`compact=true`),
`/executions/stats`, `/executions/pending-outbound`, `/executions/:id`, `/executions/:id/audit`, `/executions/:id/outbound`,
`/executions/:id/stream` (server-sent events), `/snapshots` (a caller of every tenant) and the
[reflections](Observability#reflection-what-the-runs-add-up-to-1664): `/reflections/summary` and `/reflections/hotspots` (`since`, `until`, `workflow`,
`buildId`, `experimentId`, `variantId`, `includeCanaries`), `/reflections/anomalies` (`since`, `workflow`, `bucket`, `limit` up to 1000) and
`/reflections/samples/:executionId`; `includeCanaries=true` counts the runs of the experiments' variants too, `false` only the ordinary traffic, an experiment's
control included ([the scopes](Observability#reflection-what-the-runs-add-up-to-1664)); `since` is 7 days ago unless given, names and numbers only, never a thread's owner. They are of one tenant; only
`/reflections/summary` takes `allTenants=true`, and only from an `admin`. A request names its tenant with
`?tenantId=` (`default` when it names none) or `?allTenants=true`, and a tenant the caller's token does not reach is `403
control.tenant-forbidden`. `/executions/stats` answers for the instance that was
asked, not for the cluster: `{ instanceId, startedAt, window: { from, to }, stats }`. It, `/executions`, `/executions/:id` and
`POST /executions/export` are `409 records.not-kept` in an application that keeps no execution records — the stats only when the instance has
no figures of its own. An erasure that open pauses refuse names their `pauseIds` to a caller who may answer pauses, and to an `eraser` none.
A parameter a route does not take is `400`,
and so is a request target that is not a plain path (`//`, a dot segment, an absolute URL: `control.target-invalid`). Every JSON answer is
`Cache-Control: no-store` and `{ "ok": true, "data": … }` or
`{ "ok": false, "error": { "code", "message" } }`; the message is the plane's own fixed text. A client that was told `--actor` sends it
percent-encoded as `X-AGBoss-Expected-Actor` (and `X-AGBoss-Expected-Org`); when it is not the authenticated principal the request is `403 control.actor-mismatch` and nothing runs.

### What an operator may change

Every changing route is a `POST` whose `Content-Type` is `application/json` (else `415`: a cross-site form cannot send it) with a JSON body of at most `maxBodySize` (256 KB); a field the route does not take — above all
`actor`, or another organisation or a group membership for a pause (`anyOrg`, `groups`) — is `400`, because the operator is the authenticated principal's and nobody else's. A request names its tenant with
`tenantId` in the body; one that names none is refused by an application of many tenants (`400 validation.tenant-required`), and no route
fills one in. A parameter in the query of a change is `400` too: `?dryRun=true` would be ignored.

| Route                                                      | Needs      | Body                                                                        |
| ---------------------------------------------------------- | ---------- | --------------------------------------------------------------------------- |
| `POST /pauses/:id/answer`                                  | `operate`  | `decision` or `reply`, `includeRecord?`, `anyAssignee?` (\*)                |
| `POST /pauses/:id/reassign`, `/timeout`                    | `operate`  | `assignees?` (each a text, or `{ "group": "<id>" }`), `target?`, `channel?`, `timeout?` / `clear`, `reason?`, `dryRun?`, `anyAssignee?` (\*) |
| `POST /threads/:id/cancel`, `/stop`, `/pause`, `/unpause`  | `operate`  | `ownerId?`, `anyOwner?`, `reason?`, `mode?` (stop, pause: `after-step` or `immediate`), `dryRun?` (cancel, stop) |
| `POST /threads/:id/steer`                                  | `operate`  | `instruction`, `agent?`, `unpause?`, `ownerId?`                             |
| `POST /holds/lift`, `/holds/cancel`                        | `operate`  | `executionId`, `threadId`, `reason` or `heldByBuildId` (all given apply), or `all: true`; `limit?`, `operatorReason?`, `dryRun?`, `allTenants?` |
| `POST /reflections/score-sample`                           | `operate`  | `workflow`, `maxSpendUsd` (may be left out where the host sets a default), `maxTokens?`, `sampleRate?`, `since?`, `idempotencyKey?` |
| `POST /schedules/:name/pause`, `/resume`, `/trigger`       | `operate`  | `reason?` (pause), `catchUp?` (resume), `idempotencyKey?` (trigger), `dryRun?`; the schedule's `tenantId`: with none it is looked for in the `default` tenant, and one of another tenant is `404 schedule.unknown` ([Schedules](Schedules#what-an-operator-can-do)) |
| `POST /executions/:id/feedback`                            | `operate`  | `score`, `kind`, `tags?`, `comment?`, `outcome?`                            |
| `POST /outbound-calls/:id/settle`                          | `operate`  | `outcome` (`executed` or `not-executed`), `reason`, `result?`: a call of unknown outcome (#1843); `:id` is its `idempotencyKey` |
| `POST /executions/export`                                  | `operate` (one tenant) or `admin` (`allTenants`) | `tenantId` or `allTenants: true`, `since?`, `until?` (ISO 8601, a time with its offset), `includeRunning?`, `workflow?`; answers JSON lines |
| `POST /snapshots/activate`                                 | `admin`, every tenant | `buildId`, `dryRun?`                                              |
| `POST /erase`, `GET /erase/:job`, `POST /erase/:job/cancel` | `erase`    | `selection` (`tenantId` and exactly one of `ownerId`, `threadId` and `actorId`; or `wholeTenant: true`), `dryRun?`, `abandonUndo?`, `undoDrainTimeoutMs?`, `anonymiseOrgId?` and `reassignOpenPausesTo?` (with an `actorId` only), `streamProvenance?` |

A `timeout` is a whole number of milliseconds or, counted by the pause's calendar, working time as `{ "unit": "ms" | "days", "amount": <above 0> }`
(`/timeout` takes `"none"` too, or `clear: true`).

(\*) `anyAssignee: true` acts on a pause assigned to somebody else, also when the operator is of another organisation than the one the
pause names or its channel serves. It needs `override-assignee` beside `operate`, else `403
control.capability-forbidden`; `agboss pauses … --any-assignee --remote` sends it.

`POST /reflections/score-sample` pays for model calls, so it never runs without a limit in dollars. The host may set one in
`controlPlaneHttpListener(app, { reflectionScoring: { defaultSpendUsd: usd(1), spendCeilingUsd: usd(10) } })`: the default stands in for a request
that names no `maxSpendUsd` (without it that is `400`, whatever `maxTokens` says), and a larger `maxSpendUsd` is lowered to the ceiling. Send an
`idempotencyKey` and repeat the same request after a timeout: within 24 hours it answers with the first one's report and starts no second paid batch.
A client that disconnects, by its own timeout too, stops the scoring after the call under way, whose cost and verdict are kept; the same request under the same key goes on
with what is left of its limits.
While the first still runs, and for a key given with another request, it is `409` with `reflection.score-key-in-use`.

A refusal of the application (an owner that does not match, a pause that is closed) is `409` — or `404` for something it did not
find, or `500` when the instance lacks or cannot match an actor anonymisation key (`erasure.actor-key-missing`,
`erasure.actor-key-mismatch`) — with the error's code and a fixed text: nothing was changed. A request whose `Content-Length`
exceeds the body bound (declared `Content-Length` or chunked stream) is refused `413` with `Connection: close`, half-closes after
the answer is flushed, and closes via a bounded `unref()`'d timer if a slow reader or continuing sender keeps it open (pipelined
requests on that socket are dropped); `GET /executions/:id/stream` streams with `view: "operator"`.
An error that is not known to come before the change — a step that failed after
the answer that woke it, an undo that failed in a cancel — is `500` with the error's code and `"mayHaveRun": true` next to it.
An erasure that stopped at some executions (`500 erasure.trees-failed`) stays open: the error also has its `jobId`, the first 100 `executionIds` it
failed at and their `total`, so a caller who may erase in that tenant can ask for it at `/erase/:job` or call it off. `409 erasure.abandon-not-kept`
(another instance runs the request, and `abandonUndo` was not added to it) has the `jobId`. Neither says what an execution failed on: the instance's log does.
With `streamProvenance` the status went with the first line, so the last line (`"kind": "error"`) says the same: that code, `mayHaveRun` and those fields.
`dryRun` of a cancel or a stop does not say whether the thread is the named owner's; the change itself does. A pause change never names an `ownerId`: the operator is always the one recorded.

Each change writes two `control.audit` entries under one `requestId` (the `x-request-id` of the answer): `attempted` before the application is
asked, and `outcome` when the request is over, with the `status`, `succeeded`, `refused` or `failed`, the `errorCode`, `mayHaveRun` when a failure may have come after the change, `aborted` when the
client left first, and what the change says of itself (an erasure's status as `result`, a bulk's `matched` and `changed`, the `executionId` a trigger of a schedule started). Both name the action, the principal's id, the tenant the request named, the ids the change is about (`anyOwner: true` for a thread mutation that asks for it; of a reassignment to groups the first ten as `assigneeGroups`, a JSON text, and `assigneeGroupCount`; never a person) and `dryRun`; neither
holds a body, a reason, an instruction or a pause's id (its key instead). These names and ids are not masked by your `piiPolicies`, or two
operators known by their e-mail would be one: use an actor id that is no personal data, because an erasure does not reach a log. An erasure's entries name the operator and what is forgotten by
keyed pseudonyms, and an override of a pause's assignees says `anyAssignee` and names the persons it passed over the same way (the first ten as
`bypassedAssignees`, with `bypassedAssigneeCount`), the groups (`bypassedAssigneeGroups`), the organisation the pause names (`bypassedOrgId`) and its channel (`bypassedChannel`, whose own organisation was not asked for) by their ids: give the listener an `auditKey`, a `secret("…")` of at least 32 bytes, or they change at every start.

**A change that cannot be audited does not run**: when your `Logger` throws, a PII detector of yours fails, or the entry is not taken within five seconds, the answer is
`503 control.audit-unavailable`. Stopping, pausing and cancelling a thread are the exception: they run, and the answer says
`x-agboss-audit-degraded: true`. Ship the entries to durable storage: a logger that buffers can lose what it took.

A change whose answer never came, or whose answer says `mayHaveRun`, may have run. Do not send it again blindly: steering and feedback are recorded once per request, and the rest
leaves the same state ([the table](ADR-0047-Remote-control-plane-derives-actor-from-authenticated-identity)). Read the state first.
