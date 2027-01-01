# Environments

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

The application's own settings are read in one place: `defineEnv` (#1324), in a file next to the
application. It names the process variables the application reads, once — each an `env(…)` or a
`secret(…)` reference — and is itself the dependency token a component injects:

```ts file=src/audit/audit.env.ts
// audit.env.ts — the process variables the application reads: references, no values
import { defineEnv, env, secret } from "@agboss/core";

export const auditEnv = defineEnv({
  auditUrl: env("AUDIT_URL"), // a process variable, read when the app starts
  databaseUrl: secret("DATABASE_URL"), // a Secret: no default
  port: env.integer("PORT", { default: 8080 }),
  debug: env.boolean("DEBUG", { default: false }), // true / false / 1 / 0
});
```

<!-- snippet-context
import { Application, Workflow, WorkflowStart, onStart, WorkflowFinish, Ttl } from "@agboss/core";
import { days } from "@agboss/core/units";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "@agboss/core/dto";
import { Budget, BudgetScope, BudgetPeriod, type BudgetHandler } from "@agboss/core";
import { usd, type Usd } from "@agboss/core/units";
@WorkflowStart({ name: "audit-workflow-start", description: "A request", input: WorkflowStartTextDto })
export class AuditWorkflowStart {}
@WorkflowFinish({ name: "audit-workflow-finish", description: "The answer", output: WorkflowStartTextDto })
export class AuditWorkflowFinish {}
@Workflow({
  name: "audit-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(AuditWorkflowStart)
      .toFinish(AuditWorkflowFinish),
  ],
})
export class AuditWorkflow {}
@Budget({ name: "audit-execution-budget", scope: BudgetScope.Execution })
export class AuditExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(0.1);
  }
}
@Budget({ name: "audit-tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day })
export class AuditTenantDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(1);
  }
}
@Budget({ name: "audit-application-daily-budget", scope: BudgetScope.Application, period: BudgetPeriod.Day })
export class AuditApplicationDailyBudget implements BudgetHandler {
  maxSpend(): Usd {
    return usd(5);
  }
}
// @snippet
-->

```ts file=src/audit/audit.application.ts
@Application({
  name: "audit-application",
  version: "1.0.0",
  workflows: [AuditWorkflow],
  budgets: [AuditApplicationDailyBudget, AuditTenantDailyBudget, AuditExecutionBudget],
})
export class AuditApplication {}
```

- **Components read the resolved values** with `deps: [auditEnv]`, typed `InferEnv<typeof auditEnv>`:
  every missing or unparsable variable is reported at once when the application starts, never one
  by one in a request — never `process.env` (`agboss/no-process-env` is a lint rule). A secret is a
  `Secret`; in a test, `testApp.get(auditEnv)` gives what the components got:

```ts file=src/audit/services/audit-store.service.ts
import { Injectable, type InferEnv } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

@Injectable({ deps: [auditEnv] })
export class AuditStoreService {
  constructor(private readonly settings: InferEnv<typeof auditEnv>) {}

  connectionString(): string {
    return this.settings.databaseUrl.reveal(); // the only way to the value
  }
}
```

- **Values per deployment are a profile**, not a file of their own kind: `src/config/<name>.config.ts`
  next to the application file sets them with `configureEnv`, and the selection is
  `createApp(Application, { profile: "prod" })` (`"prod,economy"` or a list layer left to right), the
  CLI's `--profile`, and `test` for `testWith(Application)` — a test never reaches dev's addresses
  by accident. A key a profile leaves out is read from the process. See Wiki → Configuration:

```ts file=src/audit/config/dev.config.ts
import { configureEnv, defineConfig } from "@agboss/core";
import { auditEnv } from "../audit.env.js";

export default defineConfig({
  env: configureEnv(auditEnv, { auditUrl: "http://localhost:4000", port: 8080, debug: true }),
});
```

- A test overrides a few: `testWith(Application, { env: configureEnv(auditEnv, { auditUrl:
"http://audit.test" }) })` — the option takes only `configureEnv` overrides (one or a list); the
  process-variable map is `processEnv`.
- **Errors** are `ConfigError.Environment` (`config.environment`), every problem at once, the
  message naming the rule, the variable and the key, never a value:
  `[environment.missing-variable] DATABASE_URL is not set (databaseUrl)`,
  `[environment.invalid-value] PORT is not an integer (port)`.
- A `Secret` prints as `***` everywhere it could be printed — logs, traces, JSON, `agboss describe`,
  error messages; only `.reveal()` gives the value. A secret comes from a process variable (in
  Cloud Run a Secret Manager secret is bound to the variable at deploy,
  `--set-secrets=DATABASE_URL=database-url:3`), or from a cloud secret store when a profile
  (`configureSecrets`) or `secret.from(…)` binds it to one; no vendor SDK is used.
- `agboss check` validates the application without running anything, creating every component the
  start creates on placeholders for the variables nothing sets (it needs no variable and no key), and
  lists the process variables the `defineEnv` references need — names only, each `value` or `secret`,
  `optional` or `has a default` when unset is fine, never a value and never whether the process
  sets it (the list for `--set-env-vars` / `--set-secrets` at deploy, #268). `agboss gate check <trigger>` fails on a
  required one that is unset (a secret's only together with `--models`).
- Dev / prod parity (12-factor): the same `providers` — the same implementations and code — in
  every profile; only values differ.
- Model provider keys are references of the driver (#1313): a driver reads its own settings —
  `OpenRouterDriver({ apiKey: secret("OPENROUTER_API_KEY"), baseUrl: env("OPENROUTER_BASE_URL",
{ default: "https://openrouter.ai/api/v1" }) })` — from the process when the application starts. A
  missing key fails the start of an app that calls the provider, naming the variable, never a value;
  `agboss check` reads the shape and writes the types without one (`agboss gate check pull-request --models` demands it). The same holds
  for the storage's keys (`piiSecret`, `idempotencySecret`) and its driver's connection. A test app
  scripts or replays its models and needs none.
- `env.optional("X")` (`env.integer.optional`, `env.boolean.optional`) reads a variable that may be
  unset — `undefined` then; a set value is still checked, and `agboss check` marks it `optional`
  (#266 S90).
