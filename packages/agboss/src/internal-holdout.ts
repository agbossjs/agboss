/**
 * The holdout's building blocks (#1468, decision 127), read by the CLI's `agboss holdout` and `gate run`'s eval stage through
 * `@agboss/core/internal`: the digest-pinned reference, the signed state under `agboss.holdout.v1`, the budget and the gap,
 * the refusal, the custodian's changes and the one function that runs a suite's holdout.
 */
export * from "./eval/holdout/index.js";
// the hidden run's environment (#1468): which model providers an application binds, and the variables each declares
export { referencesOf, type OwnedReference } from "./application/referenced-variables.js";
export { processVariableOf } from "./environments/process-variable.js";
export { requireApplication } from "./application/application.js";
export { fallbackClassesOf } from "./models/fallback-chain.js";
export { modelProviderOf } from "./models/model-provider.decorator.js";
