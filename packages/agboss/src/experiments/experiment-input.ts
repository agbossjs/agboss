import {
  ExperimentInvalidError,
  ExperimentInvalidWeightsError,
  ExperimentTooManyVariantsError,
  ExperimentUnmonitoredError,
} from "./errors.js";
import type { Monitored } from "./monitored.js";
import type { ExperimentVariantRecord } from "./record.js";
import { problemsOfWeights } from "./slot-ring.js";
import {
  BPS_PER_SLOT,
  CONTROL,
  ExperimentMode,
  FULL_BPS,
  MAX_VARIANTS,
  PromotionMode,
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
  throw new Refusal({ message: `[${problem.code}] ${problem.message}` });
}

/** The weights of a shadow mirror are rates of their own: each is checked alone, and there are at most `MAX_VARIANTS`. */
export function checkedMirrorRates(rates: Readonly<Record<string, number>>): void {
  if (Object.keys(rates).length > MAX_VARIANTS) checkedWeights(rates);
  for (const [variantId, bps] of Object.entries(rates)) checkedWeights({ [variantId]: bps });
}

/** The weight a variant ends at when it goes through all its steps. */
const lastStepOf = ({ weightBps, stepsBps = [] }: ExperimentVariantSpec): number =>
  Math.max(weightBps, ...stepsBps);

/** Throws when the steps of a variant do not rise in whole slots from its weight, or those of `open` together leave control nothing. */
export function checkedSteps(open: readonly ExperimentVariantSpec[]): void {
  for (const { variantId, weightBps, stepsBps = [] } of open) {
    for (const step of stepsBps) checkedWeights({ [variantId]: step });
    if (stepsBps.some((step, at) => step <= (stepsBps[at - 1] ?? weightBps)))
      throw new ExperimentInvalidWeightsError({
        message: `[experiment.invalid-weights] the steps of "${variantId}" do not rise from its weight ${String(weightBps)}`,
      });
  }
  const planned = open.reduce((sum, variant) => sum + lastStepOf(variant), 0);
  if (open.some((variant) => variant.stepsBps !== undefined) && planned > FULL_BPS - BPS_PER_SLOT)
    throw new ExperimentInvalidWeightsError({
      message: `[experiment.invalid-weights] the last steps add up to ${String(planned)} basis points: they leave control nothing to be compared with — all of the traffic is the promotion`,
    });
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
    throw new ExperimentInvalidError({
      message: `[experiment.invalid] variant "${variant.variantId}" names no ${mode === ExperimentMode.ShadowMirror ? "profile or buildId" : what}`,
    });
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
    throw new ExperimentInvalidError({
      message: `[experiment.invalid] variant id "${variant.variantId}" is empty, reserved or already used`,
    });
  checkedTarget(mode, variant);
}

/** Throws when the control of a split names no profile (or, for a build split, no build). */
function checkedControl(input: CreateExperimentInput): void {
  const named =
    input.mode === ExperimentMode.BuildSplit ? input.control.buildId : input.control.profile;
  if (named === undefined && input.mode !== ExperimentMode.ShadowMirror)
    throw new ExperimentInvalidError({
      message: `[experiment.invalid] control names no ${input.mode === ExperimentMode.BuildSplit ? "buildId" : "profile"}`,
    });
}

/** Throws when the input names no experiment. */
export function checkedInput(input: CreateExperimentInput): void {
  if (input.name.trim() === "" || input.workflow.trim() === "" || input.tenantScope.trim() === "")
    throw new ExperimentInvalidError({
      message: "[experiment.invalid] an experiment names its name, workflow and tenantScope",
    });
  if (input.variants.length === 0)
    throw new ExperimentInvalidError({
      message: "[experiment.invalid] an experiment has at least one variant",
    });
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
  else {
    checkedWeights(weights);
    checkedSteps(input.variants);
  }
}

/** What somebody has to see for a guardrail, a cap or a promotion to hold. */
type Seen = Exclude<keyof Monitored, "bucketWidthMs">;

/** What a guardrail needs somebody to see, when that is not how the ended runs went. */
const NEEDS: ReadonlyMap<string, Seen> = new Map([
  ["targetBuildOfflineGrace", "monitor"],
  ["maxHoldCount", "monitor"],
]);

/** What of an experiment, or of variants added to one, only a monitor does, and what it needs to see for it. */
function asksOf({
  mode,
  guardrails = {},
  promotionMode,
  variants,
}: Pick<CreateExperimentInput, "mode" | "guardrails" | "promotionMode" | "variants">): readonly {
  readonly what: string;
  readonly needs: Seen;
}[] {
  const { maxSpendUsdPerVariant, ...others } = guardrails;
  const caps = [maxSpendUsdPerVariant, ...variants.map((variant) => variant.maxSpendUsd)];
  return [
    ...Object.entries<unknown>(others)
      .filter(([, limit]) => limit !== undefined)
      .map(([name]) => ({ what: `guardrails.${name}`, needs: NEEDS.get(name) ?? "runs" })),
    // a shadow's cap is held by its own budget
    ...(mode !== ExperimentMode.ShadowMirror && caps.some((cap) => cap !== undefined)
      ? [{ what: "a spend cap", needs: "monitor" as const }]
      : []),
    ...(promotionMode === PromotionMode.AutoProgressive
      ? [{ what: "promotionMode auto-progressive", needs: "runs" as const }]
      : []),
  ];
}

/** Throws when the experiment relies on what no monitor watches: whoever sets a guardrail or a cap relies on it, so one nobody holds is refused. */
export function checkedUnmonitored(
  asked: Parameters<typeof asksOf>[0],
  monitored: Monitored,
): void {
  const { monitor, runs } = monitored;
  // each sees through the ones before it: without a monitor no rollup is read
  const isSeen: Readonly<Record<Seen, boolean>> = {
    monitor,
    runs: monitor && runs,
  };
  const undone = asksOf(asked).filter((one) => !isSeen[one.needs]);
  if (undone.length === 0) return;
  const why = !monitor
    ? "no instance runs the experiment monitor"
    : "the application records no reflection rollups (its `reflection` is disabled), so the experiment monitor cannot see how runs go";
  throw new ExperimentUnmonitoredError({
    message: `[experiment.not-monitored] ${why}, and nothing would act on ${undone.map((one) => one.what).join(", ")}: leave it out and end the experiment by hand`,
  });
}

/** A variant spec as an active variant record. */
export const activeVariant = (variant: ExperimentVariantSpec): ExperimentVariantRecord => ({
  ...variant,
  status: "active",
});
