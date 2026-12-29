/**
 * #906 AC1 (D1), part three: the errors that are not `AGBossError`s — and the `AGBossError`s the
 * first pass missed: configuration, loading, testing and fault-suite errors. One options object each.
 */
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { ProfileError } from "../../src/config/profile-error.js";
import { SurfaceError } from "../../src/trust/canonical.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import {
  AppCloseTimeoutError,
  CassetteChange,
  CassetteMissingError,
  LiveCallBlockedError,
  StaleCassetteError,
  TestFailure,
  TestSetupError,
  UnsettledWorkError,
} from "../../src/testing/errors.js";
import { StoreConformanceError } from "../../src/testing/contracts/store-conformance-check.js";
import { StoreAnswerLostError } from "../../src/testing/holds/hold-points.js";
import {
  FaultInvariant,
  FaultInvariantError,
} from "../../src/testing/faults/invariants/violations.js";
import {
  FakeGatewayError,
  FakeGatewayErrorKind,
} from "../../src/testing/gateway/fake-payment-gateway.js";
import { ModelCallFailedError } from "../../src/testing/script.js";
import { RescoreBudgetExceeded } from "../../src/eval/rescore/rescorer.js";
import { EvalStoreError } from "../../src/eval/run/store-not-isolated-error.js";
import { ShadowBoundaryError } from "../../src/eval/shadow/shadow-boundary-error.js";
import { ShadowBoundary } from "../../src/eval/shadow/shadow-kinds.js";
import { CalibrateBudgetExceeded } from "../../src/eval/calibrate/live-runner.js";
import { EvalDraftNameTakenError } from "../../src/eval/seed/draft-of-run.js";
import { HoldoutRefusal, HoldoutUnavailableError } from "../../src/eval/holdout/refusal.js";
import { HoldoutStoreError } from "../../src/eval/holdout/store.js";
import { CrashRecoveryViolationError } from "../../src/testing/chaos/chaos-errors.js";
import { DtoFuzzError, GraphFuzzError } from "../../src/testing/fuzz/fuzz-errors.js";
import { fx } from "./error-options.fx.js";

const message = "it went wrong";
export const plainFixtures: Readonly<Record<string, object>> = Object.fromEntries([
  fx(ProfileError, { message }),
  fx(EvalDraftNameTakenError, { message }),
  fx(RescoreBudgetExceeded, { message }),
  fx(ShadowBoundaryError, { miss: { boundary: ShadowBoundary.Tool, name: "lookup-tool" } }),
  fx(EvalStoreError, {
    component: "SpendReport",
    store: "OrderLedger",
    how: "injects OrderLedger by its own class",
    instead: "inject its contract, CostLedgerRepository",
  }),
  fx(CalibrateBudgetExceeded, { message }),
  fx(HoldoutStoreError, { reason: "conflict" }),
  fx(HoldoutUnavailableError, { reason: HoldoutRefusal.NoStore }),
  fx(SurfaceError, { path: "judge:a", reason: "a value with no canonical form" }),
  fx(TestFailure, { code: "test.app-closed", message }),
  fx(LiveCallBlockedError, { message }),
  fx(CassetteMissingError, { message }),
  fx(StaleCassetteError, {
    file: "a.cassette.json",
    component: "A",
    changes: [CassetteChange.Prompt],
  }),
  fx(AppCloseTimeoutError, { instance: 1, timeout: 5000 }),
  fx(UnsettledWorkError, { inFlight: 2, settleTimeout: 5000, isLoad: true }),
  fx(TestSetupError, { message }),
  fx(CrashRecoveryViolationError, {
    code: "chaos.duplicate-side-effect",
    site: {
      seam: { kind: "sendOnce", name: "charge", occurrence: 1 },
      faultPhase: "after-send-before-complete-takeover",
    },
    detail: message,
  }),
  fx(DtoFuzzError, { dto: "OrderDto", constraint: 'field "id": no value', seed: 1 }),
  fx(GraphFuzzError, {
    violations: [{ code: "fuzz.uncovered-edges", workflow: "shop-workflow", seed: 1, message }],
    report: { seed: 1, totalPathsRun: 0, workflows: [], violations: [] },
  }),
  fx(ModelCallFailedError, { failure: ModelFailure.Timeout, component: "A" }),
  fx(FakeGatewayError, { kind: FakeGatewayErrorKind.Unavailable, message }),
  fx(StoreConformanceError, { problems: ["[store-conformance.empty] nothing"] }),
  fx(StoreAnswerLostError, { message }),
  fx(FaultInvariantError, {
    scenario: "s",
    violations: [{ invariant: FaultInvariant.OneOwner, message }],
    notes: ["n"],
  }),
]);
