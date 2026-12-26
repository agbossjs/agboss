import { ComponentKind } from "../flow/runtime/records.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { workflowOf } from "../components/assemble.js";
import type { ProviderModule } from "../components/container/registrations.js";
import type { Class, Provider } from "../components/injection.js";
import { moduleOf } from "../components/module.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { containerProvidersOf } from "../models/resolution.js";
import * as P from "./effective-options.js";
import { rememberProfileEnv } from "./env-overrides.js";
import type { Milliseconds, Ttl } from "../units/index.js";
import { limitFieldsOf } from "./limit-fields.js";
import { childFieldsOf, type ChildFields } from "./child-fields.js";
import type { AssembledWorkflow } from "../workflow.js";
import { requireApplication, type ApplicationOptions } from "./application.js";
import type { BudgetOverlays, OverlaidBudgets } from "../budgets/budget-overlay.js";
import { budgetsOfApplication } from "./application-rules.js";
import { ownViolationsOf } from "./own-violations.js";
import { deploymentOf, type ApplicationDeployment } from "./deployment.js";
import { queueFairnessOf, type QueueFairness } from "./queue-fairness.js";
import { assembledRetentionsOf, retentionOf } from "./retention.js";
import type { ExecutionStreamRetention } from "./retention-stream.js";
import { sharedStorageSecretViolations } from "./storage-secret-sharing.js";
import { iamStorageOverrideViolations } from "../storage/storage-iam-rules.js";
import { rotatingEncryptionSecretViolations } from "./storage-rotating-secrets.js";
import { piiSecretRequiredViolations } from "./pii-secret-rule.js";
import { assembledRuleViolations } from "./assembled-rules.js";
import { keyFieldsOf } from "./assembled-keys.js";
import { storageFieldsOf, type StorageFields } from "../storage/storage-fields.js";
import { crossWorkflowViolations } from "./workflow-rules.js";
import { throwIfAny } from "./application-errors.js";
import type { ExecutionContextClass, TenantContextClass } from "../flow/context/context-values.js";
import { contextTokensOf } from "../components/context-tokens.js";
import { checkContextFields } from "../flow/context/context-rules.js";
import { checkObservers } from "../components/observer-checks.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { decoratedHealthChecksOf } from "../health/health-check.js";
import { decoratedSchedulesOf } from "../schedules/schedule.decorator.js";
import type { ApplicationAssembly } from "./assembly-options.js";
import type { ProfileSelection } from "../config/profile-names.js";
import { reflectionSettingsOf } from "../reflection/policy.js";
import type { ReflectionSettings } from "../reflection/run-facts.js";
import { meshOptionsOf } from "../mesh/mesh-assembly.js";
import type { MeshMeta } from "../mesh/mesh.decorator.js";
import { OutboundMasking } from "../app/outbound-masking.js";
import * as F from "./assemble-fields.js";

/**
 * The assembly of an `@Application` (#261): its own rules (names, its workflows, budgets, where the
 * infrastructure is listed), every workflow assembled with the application's providers (each model
 * resolved to one of its model providers, #266), then the
 * rules across workflows (a start is the door of one workflow, names unique in the application).
 * Every violation at once, before any model call.
 */

/** An assembled application: what `createApp` and `testWith` build an app instance from. */
export interface AssembledApplication extends StorageFields, P.ProfileFields, ChildFields {
  readonly application: Class;
  readonly name: string;
  readonly version: string;
  /** The file `@Application` is declared in: its `src/config/` folder is next to it. */
  readonly source?: string;
  /** The application's own providers and budgets, then every workflow's providers. */
  readonly modules: readonly ProviderModule[];
  /** `@Application({ providers })` as listed (its infrastructure, its model providers). */
  readonly providers: readonly Provider[];
  readonly budgets: readonly Class[];
  /** What the selected profiles change of the budgets' limits, by budget name; every reader of `budgets` applies it. */
  readonly budgetOverlays?: BudgetOverlays | undefined;
  /** `@Application({ observers })`: every execution's observers, in the order listed. */
  readonly observers: readonly Class[];
  /** `@Application({ healthChecks })` (#300): the project's readiness checks, in the order listed. */
  readonly healthChecks: readonly Class[];
  /** `@Application({ schedules })` (#1615): its recurring starts, in the order listed. */
  readonly schedules: readonly Class[];
  /** The workflows in the order listed, then the child workflows they launch that are not listed. */
  readonly workflows: readonly AssembledWorkflow[];
  /** How long a stop waits for the running executions (`@Application({ executionLimits: { shutdownTimeout } })`). */
  readonly shutdownTimeout: Milliseconds;
  /** How long a resolved pause record is kept (`retention.pauseRecords`, #267 S107). */
  readonly pauseRecordRetention: Milliseconds;
  /** How long a root execution's history is kept (`retention.executionRecords`, #401); unset = not kept. */
  readonly executionRecordRetention?: Milliseconds;
  /** How long a row of the audit log is kept (`retention.auditLog`, #501). */
  readonly auditLogRetention?: Milliseconds | undefined;
  /** How long an entry of the cost ledger is kept (`retention.costLedgerEntries`, #771). */
  readonly ledgerEntryRetention?: Milliseconds | undefined;
  /** How long a memory thread may sit idle when its workflow's `@Memory({ ttl })` says nothing (`retention.idleThreadTtl`, #1030); unset = kept. */
  readonly idleThreadTtl?: Milliseconds | undefined;
  /** How long an ended execution record keeps its uncompacted payloads (`retention.fullPayloadGraceWindow`, #865); unset = kept. */
  readonly fullPayloadGraceWindow?: Milliseconds | undefined;
  /** `retention.runTtl` (#1661): the run TTL of a workflow with no `@Memory` that sets none; unset = none given. */
  readonly runTtl?: Milliseconds | Ttl | undefined;
  /** `retention.sweepBudgetPerTick` (#1661): how long one look of the retention sweep may keep draining. */
  readonly sweepBudgetPerTick: Milliseconds;
  /** How long an ended tree's execution stream stays readable (`retention.executionStream`, #1613); unset = not recorded. */
  readonly executionStreamRetention?: ExecutionStreamRetention | undefined;
  /** The ring buffer of a tree's execution stream (`retention.maxStreamEventsPerTree`, #1613). */
  readonly maxStreamEventsPerTree: number;
  /** `retention.experiments` (#1665): how long an ended online experiment that names no `ttl` stays, with its pins. */
  readonly experimentRetention: Milliseconds;
  /** What the instance records for reflection (`@Application({ reflection })`, #1664); unset = nothing. */
  readonly reflection?: ReflectionSettings | undefined;
  /** How long a trusted mesh request's answer is kept (`@Mesh({ deduplicationTtl })`, #398). */
  readonly meshAnswerRetention: Milliseconds;
  /** Each automatic undo action's bound (`@Application({ executionLimits: { compensationTimeout } })`, #340). */
  readonly compensationTimeout: Milliseconds;
  /** How long a look of the recovery sweep waits for the erasures it finishes (`executionLimits.erasureLookTimeout`, #1400). */
  readonly erasureLookTimeout: Milliseconds;
  /** The longest pause before an erasure that met an unreadable record is tried again (`executionLimits.maxErasureRetryPause`, #1400). */
  readonly maxErasureRetryPause: Milliseconds;
  /** Whether a call's request is stored only masked (#505): what `Idempotency.sendOnce` reads. */
  readonly outboundMasking: OutboundMasking;
  /** The profiles `createApp({ profile })` named, as given: a fork is started with the same (#1286b). */
  readonly profileSelection?: ProfileSelection;
  /** The same application assembled the same way with the profile of an experiment's variant (#1665) layered over its own. */
  readonly withCandidateProfile?: (profile: ProfileSelection) => Promise<AssembledApplication>;
  /** `@Application({ executionLimits: { maxConcurrentSteps } })` (#332): the instance's cap on steps; absent = none. */
  readonly maxConcurrentSteps?: number;
  /** `@Application({ executionLimits: { maxAnswerTakes } })` (#1614); absent = the sweep's default. */
  readonly maxAnswerTakes?: number;
  /** `@Application({ deployment })` (#1465): the liveness row's interval and time to live, and the scale-to-zero rules. */
  readonly deployment: ApplicationDeployment;
  /** `@Application({ recovery: { maxTakeovers } })` (#1878): when an execution taken over again and again is held; absent = never. */
  readonly maxTakeovers?: number;
  /** `@Application({ queueFairness })` under the profiles (#1616): how the workers share the durable queues between tenants. */
  readonly queueFairness: QueueFairness;
  /** `@Mesh({ maxHops })` (#398): the longest call chain it accepts. */
  readonly maxMeshHops: number;
  /** `@Application({ mesh })` (#398 PR 2, #1320): its `@Mesh`, as recorded. */
  readonly mesh?: MeshMeta;
  /** `@Application({ endpoints })` (#398 PR 3): its `@A2AEndpoint` / `@McpEndpoint` contracts. */
  readonly endpoints: readonly Class[];
  /** The context classes it declares (#261), else the built-in ones. */
  readonly tenantContext: TenantContextClass;
  readonly executionContext: ExecutionContextClass;
  /**
   * Whether it declares a `tenantContext` at all (#1324e): then a call on its `App` that needs a
   * tenant and names none is refused (`ValidationError.TenantRequired`), never run as `"default"`.
   */
  readonly hasTenantContext: boolean;
  /** `@Application({ piiPolicies })` (#120): every workflow's, and what its own log is masked by. */
  readonly piiPolicies: readonly Class[];
}

/** The default shutdown timeout (#265 S51): under the usual 30 s grace period and the 30 s lease. */

export type { ApplicationAssembly } from "./assembly-options.js";

/**
 * The application's own module: its providers, budgets, observers and health checks (the container
 * creates them)
 * — not its `@ModelProvider` classes, which its workflows resolve their models to (#266).
 */
export const applicationModule = (
  options: ApplicationOptions,
  budgetOverlays?: OverlaidBudgets["budgetOverlays"],
): ProviderModule => ({
  owner: options.name,
  declaredIn: "@Application",
  providers: [
    ...containerProvidersOf(options.providers),
    ...budgetsOfApplication({ ...options, budgetOverlays }),
    ...(options.observers ?? []),
    ...decoratedHealthChecksOf(options.healthChecks ?? []),
    ...decoratedSchedulesOf(options.schedules ?? []),
  ],
});

const isWorkflowClass = (cls: Class): boolean =>
  declarationOf(cls)?.kind === ComponentKind.Workflow;

/** The modules of every workflow listed (each `@Workflow` class's own providers). */
export const workflowModules = (workflows: readonly Class[]): ProviderModule[] =>
  workflows.flatMap((workflow) => {
    if (!isWorkflowClass(workflow)) return [];
    const module = moduleOf(workflow);
    return [{ owner: module.name, providers: module.providers ?? [] }];
  });

/** Each workflow assembled; the rule violations of all of them collected, other errors rethrown. */
async function assembleWorkflows(
  workflows: readonly Class[],
  modules: readonly ProviderModule[],
  assembly: ApplicationAssembly,
  profiles: P.AppliedProfiles & { readonly application: Class },
): Promise<{ readonly assembled: AssembledWorkflow[]; readonly errors: ConfigError.GraphRules[] }> {
  const assembled: AssembledWorkflow[] = [];
  const errors: ConfigError.GraphRules[] = [];
  const owner = profiles.options;
  const contexts = contextTokensOf(F.declaredContextsOf(owner));
  for (const workflow of workflows) {
    try {
      const own = {
        ...owner,
        application: profiles.application,
        patch: profiles.patchOf(workflow),
      };
      const bundle = await workflowOf(workflow, modules, own, contexts, assembly.processEnv);
      assembled.push(P.withAppliedProfiles(bundle, profiles));
    } catch (error) {
      if (!(error instanceof ConfigError.GraphRules)) throw error;
      errors.push(error);
    }
  }
  return { assembled, errors };
}

/** The declared contexts and observers, each checked (the first rule broken throws). */
function checkedOptions(options: ApplicationOptions): void {
  checkContextFields(options);
  checkObservers(options.observers ?? []);
}

/** The rules that need the assembled application whole, then its profile environment remembered. */
function checkAssembled(result: AssembledApplication, assembly: ApplicationAssembly): void {
  // the storage's secrets are read by nothing else (#1324b): needs the assembled workflows and options
  throwIfAny(sharedStorageSecretViolations(result), []);
  // a key sealed under what a storage keeps, or a PII policy tokenizes, does not rotate live (#1619)
  throwIfAny(rotatingEncryptionSecretViolations(result), []);
  // an IAM storage driver's url overridden by a profile's configureEnv (#1619 AC5)
  throwIfAny(iamStorageOverrideViolations(result.name, result.storage, result.envOverrides), []);
  // a durable database with a PII surface needs the key a checkpoint is sealed under (#1401); a test's assembly has its own
  if (assembly.withoutIdempotencyKeys !== true) throwIfAny(piiSecretRequiredViolations(result), []);
  rememberProfileEnv(result.workflows, result.envOverrides);
}

export async function applicationOf(
  application: Class,
  assembly: ApplicationAssembly = {},
  where = "createApp",
): Promise<AssembledApplication> {
  const applied = await P.appliedProfilesOf(requireApplication(application, where), assembly);
  const { options, source, budgetOverlays } = applied;
  checkedOptions(options);
  const own = await ownViolationsOf(application, applied);
  // a child workflow is a workflow of the application, listed or not (#263 S74 c)
  const all = withChildWorkflows(options.workflows);
  const modules = [applicationModule(options, budgetOverlays), ...workflowModules(all)];
  const workflows = all.filter(isWorkflowClass);
  const { assembled, errors } = await assembleWorkflows(workflows, modules, assembly, {
    ...applied,
    application,
  });
  if (errors.length === 0) P.checkAppliedProfiles(applied, assembled);
  const rules = assembledRuleViolations(options, applied.componentOptions, assembled, assembly);
  throwIfAny([...own, ...crossWorkflowViolations(assembled), ...rules], errors);
  const result: AssembledApplication = {
    application,
    name: options.name,
    version: options.version,
    ...(source === undefined ? {} : { source }),
    modules,
    ...F.listedOf(options, budgetOverlays),
    budgetOverlays,
    workflows: assembled,
    ...P.profileFieldsOf(applied),
    ...limitFieldsOf(options),
    deployment: deploymentOf(options.deployment),
    queueFairness: queueFairnessOf(options),
    ...assembledRetentionsOf(retentionOf(options.retention)),
    reflection: reflectionSettingsOf(options.reflection),
    ...storageFieldsOf(options.storage),
    outboundMasking: new OutboundMasking({ requiresMask: F.hasPiiPolicies(options, assembled) }),
    ...childFieldsOf(options),
    ...(assembly.profile === undefined ? {} : { profileSelection: assembly.profile }),
    ...meshOptionsOf(options),
    ...F.declaredContextsOf(options),
    hasTenantContext: options.tenantContext !== undefined,
    withCandidateProfile: (candidateProfile) =>
      applicationOf(application, { ...assembly, candidateProfile }, where),
    ...keyFieldsOf(options),
  };
  checkAssembled(result, assembly);
  return result;
}
