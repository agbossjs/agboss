import {
  ExperimentInvalidError,
  ExperimentInvalidWeightsError,
  ExperimentTooManyVariantsError,
} from "./errors.js";
import type { ExperimentVariantRecord } from "./record.js";
import { problemsOfWeights } from "./slot-ring.js";
import {
  CONTROL,
  ExperimentMode,
  MAX_VARIANTS,
  type CreateExperimentInput,
  type ExperimentVariantSpec,
} from "./types.js";

/** The refusals of an experiment's input (#1665): each names its own error, and none writes anything. */

/** Throws the refusal `problemsOfWeights` finds in `weights`, if any. */
export function checkedWeights(weights: Readonly<Record<string, number>>): void {
  const [problem] = problemsOfWeights(weights);
  if (problem === undefined) return;
  const Refusal =
    problem.code === "experiment.too-many-variants"
      ? ExperimentTooManyVariantsError
      : ExperimentInvalidWeightsError;
  throw new Refusal(`[${problem.code}] ${problem.message}`);
}

/** The weights of a shadow mirror are rates of their own: each is checked alone, and there are at most `MAX_VARIANTS`. */
export function checkedMirrorRates(rates: Readonly<Record<string, number>>): void {
  if (Object.keys(rates).length > MAX_VARIANTS) checkedWeights(rates);
  for (const [variantId, bps] of Object.entries(rates)) checkedWeights({ [variantId]: bps });
}

/** What a variant of `mode` has to name: the profile of a profile split, the build of a build split. */
function checkedTarget(mode: ExperimentMode, variant: ExperimentVariantSpec): void {
  const what = mode === ExperimentMode.BuildSplit ? "buildId" : "profile";
  const named = mode === ExperimentMode.BuildSplit ? variant.buildId : variant.profile;
  // a shadow mirror runs a profile or a build of the same application
  if (
    mode === ExperimentMode.ShadowMirror
      ? variant.profile === undefined && variant.buildId === undefined
      : named === undefined
  )
    throw new ExperimentInvalidError(
      `[experiment.invalid] variant "${variant.variantId}" names no ${mode === ExperimentMode.ShadowMirror ? "profile or buildId" : what}`,
    );
}

/** Throws when a variant spec cannot be one of `mode`, or reuses an id of `taken`. */
export function checkedVariant(
  mode: ExperimentMode,
  variant: ExperimentVariantSpec,
  taken: ReadonlySet<string>,
): void {
  if (
    variant.variantId.trim() === "" ||
    variant.variantId === CONTROL ||
    taken.has(variant.variantId)
  )
    throw new ExperimentInvalidError(
      `[experiment.invalid] variant id "${variant.variantId}" is empty, reserved or already used`,
    );
  checkedTarget(mode, variant);
}

/** Throws when the control of a split names no profile (or, for a build split, no build). */
function checkedControl(input: CreateExperimentInput): void {
  const named =
    input.mode === ExperimentMode.BuildSplit ? input.control.buildId : input.control.profile;
  if (named === undefined && input.mode !== ExperimentMode.ShadowMirror)
    throw new ExperimentInvalidError(
      `[experiment.invalid] control names no ${input.mode === ExperimentMode.BuildSplit ? "buildId" : "profile"}`,
    );
}

/** Throws when the input names no experiment. */
export function checkedInput(input: CreateExperimentInput): void {
  if (input.name.trim() === "" || input.workflow.trim() === "" || input.tenantScope.trim() === "")
    throw new ExperimentInvalidError(
      "[experiment.invalid] an experiment names its name, workflow and tenantScope",
    );
  if (input.variants.length === 0)
    throw new ExperimentInvalidError("[experiment.invalid] an experiment has at least one variant");
  if (input.variants.length > MAX_VARIANTS)
    checkedWeights(Object.fromEntries(input.variants.map((variant, at) => [`v${String(at)}`, 0])));
  checkedControl(input);
  const taken = new Set<string>();
  for (const variant of input.variants) {
    checkedVariant(input.mode, variant, taken);
    taken.add(variant.variantId);
  }
  const weights = Object.fromEntries(
    input.variants.map((variant) => [variant.variantId, variant.weightBps]),
  );
  if (input.mode === ExperimentMode.ShadowMirror) checkedMirrorRates(weights);
  else checkedWeights(weights);
}

/** A variant spec as an active variant record. */
export const activeVariant = (variant: ExperimentVariantSpec): ExperimentVariantRecord => ({
  ...variant,
  status: "active",
});
