/** What the CLI takes of the eval suites of one node (#862, #870), through `@agboss/core/internal`. */
export { runNodeSuite, suiteDirOf } from "./run/node-run.js";
export type { NodeRunOptions } from "./run/node-types.js";
export { seedSuite, type EvalDraftsFile } from "./seed/seed.js";
export { evalSuiteOf } from "./suite/eval-suite.decorator.js";
export {
  surrogatedCaseDraft,
  surrogatedSeedDraft,
  type Surrogated,
  type SurrogateShapes,
} from "./case-surrogates.js";
export {
  createSurrogates,
  surrogateSaltFingerprint,
  surrogateSaltOf,
  type FieldSurrogateGenerator,
  type SurrogateOptions,
  type SurrogateStream,
  type Surrogates,
} from "../pii/surrogate/index.js";
