/**
 * #906 AC1: each exported error's documented options (without `cause`), typed by its constructor —
 * `tsc` checks them — and keyed by the class's name. Part two: `error-options.fixtures-flow.ts`.
 */
import { StoreError } from "../../src/core/error-families/store-errors.js";
import * as root from "../../src/index.js";
import * as internal from "../../src/internal.js";
import * as stores from "../../src/stores/index.js";
import * as cloud from "../../src/cloud/index.js";
import * as models from "../../src/models/index.js";
import { ModelKind } from "../../src/llm/decision-errors.js";
import { seconds } from "../../src/units/index.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { fx } from "./error-options.fx.js";
import { flowFixtures } from "./error-options.fixtures-flow.js";

const message = "it went wrong";

export const fixtures: Readonly<Record<string, object>> = Object.fromEntries([
  fx(root.ApplicationStoppingError, { message }),
  fx(root.ErasureInProgressError, {}),
  fx(root.ForkSourceGoneError, {}),
  fx(internal.MigrationRefusedError, { reason: internal.MigrationRefusal.StopRequired, message }),
  fx(root.EffectErasedError, {}),
  fx(root.ActorKeyMismatchError, {}),
  fx(root.ActorKeyMissingError, {}),
  fx(root.CheckpointUnsealError, { reason: root.UnsealReason.KeyLost }),
  fx(internal.ExecutionCancelledError, { message }),
  fx(internal.ExecutionStoppedError, { message }),
  fx(internal.ExecutionPausedError, { message }),
  fx(internal.ExecutionStopFencedError, {
    scopeKey: "acme:root-1",
    tenantId: "acme",
    rootExecutionId: "root-1",
    leaseExecutionId: "child-1",
    token: 2,
    effect: "charge",
  }),
  fx(internal.ExecutionPauseFencedError, {
    scopeKey: "acme:root-1",
    tenantId: "acme",
    rootExecutionId: "root-1",
    leaseExecutionId: "child-1",
    token: 2,
    effect: "charge",
  }),
  fx(root.ExecutionLeaseLostError, { rootExecutionId: "root-1" }),
  fx(stores.InvalidA2APageTokenError, {}),
  fx(stores.ReflectionDeltaInvalidError, { reason: "tokens is no whole number from 0" }),
  fx(root.ReflectionJudgeRefusedError, {
    workflow: "desk-workflow",
    refusal: root.JudgeRefusal.NoCertificate,
  }),
  fx(root.ReflectionScoreKeyError, { isRunning: true }),
  fx(root.ExperimentError, { message }),
  fx(root.NotPausedError, { message }),
  fx(cloud.SecretStoreError, { message, status: 503 }),
  fx(models.ModelProviderFailureError, { failure: ModelFailure.Timeout, retryAfter: seconds(1) }),
  fx(root.ModelCallError, { code: "model.circuit-open", provider: "openai", message }),
  fx(models.ModelProviderInputError, { kind: "image", mediaType: "image/png" }),
  fx(root.ToolTimeoutError, { timeout: seconds(1) }),
  fx(root.ToolRefusal, { reason: "outside the workspace", guide: "Use read-file-tool" }),
  fx(root.SpendOutsideStepError, { message }),
  fx(root.ExecutionContextUnavailableError, { message }),
  ...Object.entries(flowFixtures),
]);
