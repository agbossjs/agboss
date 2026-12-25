import { ComponentKind } from "../flow/runtime/records.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { recordOptionKeys } from "../components/option-keys.js";
import { APPLICATION_KEYS } from "../components/decorator-options.js";
import type { SecretsOption } from "../environments/overrides.js";
import type { PromptVariables } from "../components/prompt-variables.js";
import { callerFile } from "../components/call-site.js";
import type { Class, Provider, ServiceEntry } from "../components/injection.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { Milliseconds } from "../units/index.js";
import type { ApplicationDefaults } from "../flow/decorators/workflow.js";
import type { ExecutionContextClass, TenantContextClass } from "../flow/context/context-values.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import type { ExecutionObserver } from "../core/observer-hooks.js";
import type { ApplicationDeploymentOptions } from "./deployment.js";
import type { ReflectionPolicyConfig } from "../reflection/policy.js";
import type { HoldPolicy } from "./hold-policy.js";
import type { ApplicationQueueFairnessOptions } from "./queue-fairness.js";
import type { ApplicationRecoveryOptions } from "./recovery-options.js";
import type { RetentionOptions } from "./retention.js";
import type { Placements } from "../flow/analyse/child-placements.js";
import { withStorageProviders, type ApplicationStorage } from "../storage/storage-assembly.js";

/**
 * `@Application({ isolatedWorker })` (#1286b, D9): the module a forked process loads to build the
 * application — its default export is the `@Application` class (usually the module that declares
 * it, `{ entry: import.meta.url }`). The fork builds it with the same settings and the same shared
 * stores as this instance (the child queue must be one the processes share: a SQLite file, PostgreSQL,
 * MongoDB, Redis — not the in-memory one), claims one child by its id, runs it and exits when it
 * ends or pauses. A fork that dies is a lost lease: another worker takes over and the child is
 * forked again.
 */
export interface IsolatedWorkerOptions {
  /** A file URL (`import.meta.url`) or an absolute path of the entry module. */
  readonly entry: string;
  /**
   * How long a process may take from its start to the claim of its child, loading your modules and connecting to the stores included.
   * One that takes longer is ended and started again (`isolated-worker.ended-hung` in the log). Default `minutes(1)`, at most 24 hours
   * (`[limits.timeout-invalid]`): raise it when your application starts slowly.
   */
  readonly startTimeout?: Milliseconds;
}

/** `@Application({ executionLimits })`: the limits of what the instance runs. */
export interface ApplicationExecutionLimits {
  /**
   * How long a child with `ChildPlacement.OtherWorker` waits for a worker other than the one that
   * launched it (#1286, D9): when none claims it in time its parent's step fails with
   * `StepError.ChildWorkerUnavailable` — it never runs on the launching instance. Default `minutes(1)`;
   * at most 24 hours (`[limits.timeout-invalid]`, #1141).
   */
  readonly childClaimTimeout?: Milliseconds;
  /**
   * How long `app.close()` (and SIGTERM / SIGINT) takes at most (#265 S51): the running executions,
   * interrupted `min(seconds(5), 20 %)` of it before its end (#367 S3: the grace for their step
   * bodies), stay `running` for another instance. Default `seconds(25)` — under the 30 s lease.
   * At most 24 hours (`[limits.timeout-invalid]`, #1141): a longer timer would fire at once.
   */
  readonly shutdownTimeout?: Milliseconds;
  /**
   * How many agent, router and action steps — a launch's branches too — this application instance
   * runs at once (#332), over every tree and every tenant: a whole number from 1
   * (`[limits.max-concurrent-steps-invalid]`). A step without a free slot waits in the instance's
   * queue (a step closing a branch first, then the deepest) — never an error; a full instance is
   * `Degraded` in `app.checkReadiness()` and its recovery sweep leaves orphaned executions to other
   * instances. Unset → no cap.
   *
   * Not a limit of memory where children run as `IsolatedWorker`: a process that only waits for its own children holds no slot but
   * stays alive, so an instance has up to this many processes at each depth of a tree. Never more than this many are at work: one whose
   * wait is over starts its next step once it has a slot again. An instance claims at most as many `AnyWorker` children of one
   * depth, waiting ones included, and leaves the next to other instances.
   */
  readonly maxConcurrentSteps?: number;
  /**
   * How many answered executions this instance tries to take at once (#1614): a whole number from 1
   * (`[limits.max-answer-takes-invalid]`). A store that tells of answers tells every worker; one gets the execution's lease, the
   * others tried in vain. A place is free again once the lease is taken or refused, so it does not bound how many executions run:
   * `maxConcurrentSteps` does. Raise it with the store's connections, lower it when a burst of answers loads the store. Default 10.
   */
  readonly maxAnswerTakes?: number;
  /**
   * How long each automatic undo action may run (#340): an `@Action({ compensateWith })` undone
   * because no path could — its finished branches when a join fails — runs with a clean-up
   * `executionContext.signal` that aborts after this (and on a lost lease or the app's stop), not
   * the execution's; the wait for the launch's steps still running before the undo has the same
   * bound. Default `seconds(15)`; at most 24 hours (`[limits.timeout-invalid]`, #1141).
   */
  readonly compensationTimeout?: Milliseconds;
  /**
   * How long one look of the recovery sweep waits for the erasures it finishes (#1400: `app.eraseData` requests whose
   * instance died or that failed) before it goes on to the runs of instances that died; an erasure that takes longer
   * goes on beside the looks. Default `seconds(10)`; at most 24 hours (`[limits.timeout-invalid]`).
   */
  readonly erasureLookTimeout?: Milliseconds;
  /**
   * The longest an instance leaves alone an erasure that met a record it cannot read (`StoreError.UnreadableRecord`,
   * #1400) before it tries again by itself: 5 minutes after the first failure, twice as long after each next one, up to
   * this. A request asked again by hand (`app.eraseData`) runs at once. The same pauses hold for the files the `ttl` and orphan sweeps of `S3FileRepository`
   * cannot remove for such a record. Default `hours(6)`; at most 24 hours
   * (`[limits.timeout-invalid]`).
   */
  readonly maxErasureRetryPause?: Milliseconds;
}

/**
 * `@Application` (#261) — the one point of the whole app: what `createApp(App, { profile })` and
 * `testWith(App)` take. It lists the top-level workflows, the infrastructure (`providers`: a
 * framework contract's implementation, found by inheritance; none → the built-in in-memory default;
 * its model providers, #266)
 * and every budget of the application. Its settings come from the profiles next to its file
 * (`src/config/<name>.config.ts`) and from `defineEnv` references.
 */
export interface ApplicationOptions {
  /** Ends with `-application` (`job-scout-application`). */
  readonly name: string;
  /** The release version (each workflow's own `version` is its behaviour version). */
  readonly version: string;
  /** The top-level workflows; `app.execute(Start, …)` runs any of them by its start. */
  readonly workflows: readonly Class[];
  /**
   * Infrastructure, the only place it is registered: classes that `extends` a framework contract
   * (`CostLedgerRepository`, `ExecutionRecordRepository`, `PausedExecutionRepository`,
   * `BaseCheckpointSaver`), created by the container — never `new`; and the `@ModelProvider`
   * classes (#266) every model of the application resolves to by `serves` — none listed → the
   * built-in `OpenRouterModelProvider` + `DecisionsModelProvider`, one listed → the list is complete.
   * Ordinary `@Injectable` services may be listed here too (#387: an A2A caller resolver): one
   * instance for every workflow, like a class a workflow lists.
   */
  readonly providers?: readonly Provider[];
  /**
   * Static `{{key}}` values of every prompt of the application (#1347c): texts or `defineEnv` references
   * (`appEnv.companyName`), read once at assembly. A workflow's own `promptVariables`, and a component's,
   * win over them. A secret reference is `[prompt.secret-in-instructions]`: a secret never reaches a model.
   */
  readonly promptVariables?: PromptVariables;
  /**
   * The `@Channel({ target })` classes of the application's pause targets (#1307): the transport of
   * each `@ToolApproval` and `@ExternalTask`, created by the container like a provider. Several
   * channels for one target need a `@ChannelSelector`.
   */
  readonly channels?: readonly Class[];
  /** The `@ChannelSelector` classes: each picks the channel of one target (#1307). */
  readonly channelSelectors?: readonly Class[];
  /** The `@ChannelListener` classes: told of every pause of the application (#1307, #1310). */
  readonly channelListeners?: readonly Class[];
  /**
   * The application's services (#1324): `@Injectable`, `@McpServer` and `@A2AAgent` classes bound to
   * abstract ports with their `injectAs`, and values bound with `provide(TOKEN, value)`. One instance
   * for every workflow; a workflow's own `services` bind the same port over these, for that workflow
   * alone. A concrete class reached through `deps` needs no listing.
   */
  readonly services?: readonly ServiceEntry[];
  /**
   * Where the application's rows go (#1321): `storage: AppDatabaseStorage`, or `storage: { database,
   * cluster?, objects? }` — `@DatabaseStorage`, `@ClusterStorage` and `@ObjectStorage` classes, each
   * holding its driver (`SqliteDriver`, `PostgresDriver`, `RedisDriver`, `S3Driver`, …). The stores
   * come from the drivers: a store class listed in `providers` beside it is
   * `[storage.providers-conflict]`. `auditLogTtl` and `ledgerEntriesTtl` of the database are where
   * `retention.auditLog` and `retention.costLedgerEntries` were.
   */
  readonly storage?: ApplicationStorage;
  /**
   * The secrets of the application's `defineEnv`s that a cloud store holds (#1619):
   * `[configureSecrets(appEnv, AwsSecretsManagerProvider({ region }), { apiKey: "prod/api-key" })]`. They are fetched
   * when the application starts, fail-closed, and kept fresh while it runs; a profile's `secrets` win per key.
   */
  readonly secrets?: SecretsOption;
  /** Every `@Budget` of the application (`config/budget.config.ts`). */
  readonly budgets?: readonly Class[];
  /**
   * The `@Observer` classes, the only place observers are registered: one instance each, called
   * for every execution of the application — child executions included — within the
   * `workflows` / `agents` its decorator names. None listed → no observer is called.
   */
  readonly observers?: readonly Class<ExecutionObserver>[];
  /**
   * The project's readiness checks (#300): `@HealthCheck` classes, the only place they are listed — created by the container, run by `app.checkReadiness()` each
   * under its own `timeout`, besides the framework's own (the stores, the model providers' circuit
   * breakers, the recovery loop).
   */
  readonly healthChecks?: readonly Class[];
  /**
   * The recurring starts of the application (#1615): `@Schedule` classes, the only place they are listed — created by the
   * container, fired by the instances that run the background work: one slot starts one execution, whatever crashes.
   */
  readonly schedules?: readonly Class[];
  /**
   * The `@ModelProvider` class every model of the application is served from unless its workflow
   * or its component names another (#1313): `Component.modelProvider ?? Workflow.modelProvider ??
   * Application.modelProvider`. List it in `providers`.
   */
  readonly modelProvider?: Class;
  /**
   * The application's identity and rules in the mesh (#398, #1320): its `@Mesh` class — `signingKey`
   * (envelopes, run reports and HTTP requests signed, EdDSA), `peers` whose signatures it verifies (any
   * of their `verifyKeys`), `inboundMode`, `maxHops`, `deduplicationTtl`. A request's budget, deadline,
   * origin and idempotency key are honoured only for an authenticated peer with a valid signature.
   */
  readonly mesh?: Class;
  /**
   * What the application serves to other applications (#398 PR 3): its `@A2AEndpoint` and
   * `@McpEndpoint` classes — `a2aHttpListener` serves only a listed one
   * (`[application.endpoint-unlisted]`), and `agboss describe --json` lists them as exported contracts.
   */
  readonly endpoints?: readonly Class[];
  /** The application's runtime limits, grouped (#1318c, D9). See `ApplicationExecutionLimits`. */
  readonly executionLimits?: ApplicationExecutionLimits;
  /**
   * Where the processes of the children with `ChildPlacement.IsolatedWorker` start (#1286b, D9),
   * required when a workflow of the application runs with it (`[application.isolated-worker-invalid]`).
   * Each such child runs in a process of its own, forked by this instance, which is a worker with its
   * own `instanceId` that claims only that child. See `IsolatedWorkerOptions`.
   */
  readonly isolatedWorker?: IsolatedWorkerOptions;
  /** How executions whose process died are taken over (#1616): when one is held instead of started again. */
  readonly recovery?: ApplicationRecoveryOptions;
  /**
   * How the instances of this application tell a deployment what builds are alive (#1465, ADR-0043): the liveness row's
   * interval and time to live, and the rules for an application that scales to zero. See `ApplicationDeploymentOptions`.
   */
  readonly deployment?: ApplicationDeploymentOptions;
  /**
   * How the workers of the cluster share the durable queues — queued roots and `AnyWorker` children — between tenants, and how
   * many of them one tenant may have running at once (#1616). See `ApplicationQueueFairnessOptions`.
   */
  readonly queueFairness?: ApplicationQueueFairnessOptions;
  /**
   * How long each kind of row the application keeps stays (#834): pause records, execution
   * records, the audit log, cost ledger entries, idempotent effects, outbound calls, mesh answers and
   * A2A tasks — the one place a retention is set, `[application.retention-invalid]`. See
   * `RetentionOptions`.
   */
  readonly retention?: RetentionOptions;
  /**
   * The project's tenant level (#261): a subclass of `TenantContext` with DTO field decorators
   * (`config/context.config.ts`). Its fields are then required at every `app.execute(…, { tenant })`;
   * omitted → the built-in `TenantContext` (`tenant: { tenantId? }`, default `"default"`).
   */
  readonly tenantContext?: TenantContextClass;
  /**
   * The project's execution level (#261): a subclass of `ExecutionContext` — who the execution
   * talks to and what else it carries. Its fields come as `app.execute(…, { execution })`;
   * omitted → the built-in `ExecutionContext`, and `execution` does not compile. Identity only,
   * never secrets.
   */
  readonly executionContext?: ExecutionContextClass;
  /**
   * The PII policies of every agent and router of every workflow (#120): `@PiiPolicy` classes. Lists
   * add up — a workflow's and an element's own come on top, `excludePiiPolicies` removes one for an
   * agent's or a router's model and tools; logs and traces are always masked by them.
   */
  readonly piiPolicies?: readonly Class[];
  /**
   * The guardrails of every agent and model router of every workflow (#120): `@InputGuardrail` /
   * `@OutputGuardrail` classes. Lists add up — a workflow's and an element's own come on top,
   * `excludeGuardrails` removes one for an agent or a router.
   */
  readonly guardrails?: readonly Class[];
  /**
   * The tool interceptors of every agent's tool calls in every workflow (#384): `@ToolInterceptor`
   * classes, outer first. Lists add up — a workflow's, an agent's and a tool's own come after;
   * `excludeToolInterceptors` removes one for an agent or a tool.
   */
  readonly toolInterceptors?: readonly Class[];
  /**
   * Defaults of every workflow (#261): merged field by field under each workflow's own `defaults`
   * — the most specific level that sets a field wins (component over workflow over application).
   */
  readonly defaults?: ApplicationDefaults;
  /**
   * What the framework does on its own about a tree it holds (#1552): per `HoldReason`, lift it onto a build proven to
   * continue it, tell an operator through a `HoldEscalationNotice` channel, and — opt-in — cancel it after a `ttl` with its
   * undo. Safe defaults when unset: never a cancel. A workflow's own `holdPolicy` wins field by field. See `HoldPolicy`.
   */
  readonly holdPolicy?: HoldPolicy;
  /**
   * What the application records for reflection (#1664): hourly counters of its ended runs and a bounded ring of anomaly
   * samples, kept past `historyTtl`, at no model cost. Unset: `Reflection.periodic()` — the rollups 30 days, 25 samples per
   * workflow, kind and slice (primary, an experiment's variant, shadow) 14 days. `Reflection.disabled()`, or `rollupTtl: Ttl.None`, records nothing.
   */
  readonly reflection?: ReflectionPolicyConfig;
  /**
   * How long an outbound call (`Idempotency.sendOnce`, an A2A send) may stay of unknown outcome before the log warns
   * (`outbound-call.unsettled`): nothing ends one on its own, an operator does with `app.settleOutboundCall`. Counted
   * from its last attempt; the warning comes again after the same time while one waits. A positive duration
   * (`[limits.timeout-invalid]`). Default `hours(24)`.
   */
  readonly pendingCallWarningAfter?: Milliseconds;
}

/** What `@Application` recorded: its options and the file it is declared in. */
export interface ApplicationDeclaration {
  readonly options: ApplicationOptions;
  /** The options as written, before the shelves, storage and services became providers (#1318: profiles replace them). */
  readonly written: ApplicationOptions;
  readonly source?: string;
  /** What an amended application (`amendedApplicationOf`) makes of the options once the profiles are applied. */
  readonly amend?: OptionsAmendment;
}

/** What the selected profiles say of what an amendment changes. */
export interface AmendedProfiles {
  /** The placements they give the child workflows. */
  readonly placements: Placements | undefined;
}

/** Options made of others: the last word on them, over the profiles'. */
export type OptionsAmendment = (
  options: ApplicationOptions,
  profiles: AmendedProfiles,
) => ApplicationOptions;

const applications = new WeakMap<Class, ApplicationDeclaration>();

/** The applications that list each workflow, as they are declared (loaded modules only). */
const listedIn = new WeakMap<Class, Class[]>();

/**
 * `options` with the flat shelves (`channels`, `channelSelectors`, `channelListeners`) listed in
 * `providers`, after the application's own: everything downstream reads one list (#1307).
 */
function withShelfProviders(options: ApplicationOptions): ApplicationOptions {
  const shelves = [
    ...(options.channels ?? []),
    ...(options.channelSelectors ?? []),
    ...(options.channelListeners ?? []),
  ];
  if (shelves.length === 0) return options;
  const listed = options.providers ?? [];
  return { ...options, providers: [...listed, ...shelves.filter((cls) => !listed.includes(cls))] };
}

/**
 * The options as everything downstream reads them: `storage` becomes the stores in `providers`, the
 * shelves and `services` join them — one list. The storage's step is the last: it remembers the
 * options it was given, so a step after it would hide them from the storage rules.
 */
export const declaredOptionsOf = (options: ApplicationOptions): ApplicationOptions =>
  withStorageProviders(withServices(withShelfProviders(options)));

export function Application(options: ApplicationOptions) {
  const source = callerFile();
  return <TClass extends Class>(value: TClass): TClass => {
    const written = options;
    recordOptionKeys(value, "Application", written, APPLICATION_KEYS);
    const declared = declaredOptionsOf(written);
    applications.set(
      value,
      source === undefined
        ? { options: declared, written }
        : { options: declared, written, source },
    );
    // a child workflow belongs to its parents' application, listed or not (#263)
    for (const workflow of withChildWorkflows(options.workflows))
      listedIn.set(workflow, [...(listedIn.get(workflow) ?? []), value]);
    return value;
  };
}

/** The `services` listed with the providers: one list, the application's own instances. */
function withServices(options: ApplicationOptions): ApplicationOptions {
  const { services, ...rest } = options;
  if (services === undefined) return options;
  return { ...rest, providers: [...(options.providers ?? []), ...services] };
}

/** What `@Application` recorded on a class; `undefined` for any other class. */
export const applicationDeclarationOf = (cls: Class): ApplicationDeclaration | undefined =>
  applications.get(cls);

/** The `@Application` declaration of a class; anything else fails, naming the fix. */
export function requireApplication(cls: Class, where: string): ApplicationDeclaration {
  const declaration = applications.get(cls);
  if (declaration !== undefined) return declaration;
  const name = cls.name || "(anonymous class)";
  const fix =
    declarationOf(cls)?.kind === ComponentKind.Workflow
      ? `${name} is a @Workflow — list it in an @Application({ name, version, workflows: [${name}] }) and pass the application`
      : `decorate ${name} with @Application({ name, version, workflows })`;
  throw new ConfigError.Component({ message: `${where} takes an @Application class: ${fix}` });
}

/**
 * The same application under a class of its own, its options changed by `amend` after its profiles (#1625: a proof runs
 * without the declared stores). The declared one is not touched, and no workflow is listed in the amended one.
 */
export function amendedApplicationOf(application: Class, amend: OptionsAmendment): Class {
  const declaration = requireApplication(application, "amendedApplicationOf");
  const amended = {
    [application.name]: class {
      readonly declared = application;
    },
  }[application.name] as Class;
  applications.set(amended, { ...declaration, amend });
  return amended;
}

/** The applications loaded so far that list `workflow` (the CLI's commands on one workflow, eval). */
export const applicationsListing = (workflow: Class): readonly Class[] =>
  listedIn.get(workflow) ?? [];
