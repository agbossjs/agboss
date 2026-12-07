import { violation, type RuleViolation } from "../../graph/rule-error.js";
import { cohortsOf, isSlicePath } from "./cohorts.js";
import { isHoldoutBudget, isHoldoutMaxGap } from "../holdout/budget.js";
import { parseHoldoutReference } from "../holdout/reference.js";
import { isEvalTier } from "./tier.js";
import { DEFAULT_DRIFT_MIN_SAMPLES } from "../drift/drift-types.js";
import type { EvalRuleCode } from "./eval-rule-codes.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";

/**
 * The rules of what a suite says of its gate (#864): the tier of a case is `core` or `full`
 * (`[eval.tier-invalid]`), a slice reads a dotted path of `input.`, `tenant.` or `execution.` and its
 * dimension is a word (`[eval.slice-invalid]`) that at least one case has a value for
 * (`[eval.slice-empty]`), a tolerance is a share from 0 to 1 (`[eval.tolerance-invalid]`), a Pareto
 * budget is a share from 0 — the retry rate from 0 to 1 (`[eval.pareto-invalid]`) — and a cost budget
 * has its twin in tokens, which an unpriced provider never moves (`[eval.pareto-token-twin]`), and a
 * noise floor is a share from 0 (`[eval.ratchet-floor-invalid]`).
 * The holdout a suite pins is a digest-pinned reference with a threshold and a budget in range (`[eval.holdout-invalid]`, #1468).
 */

const bad = (meta: EvalSuiteMeta, code: EvalRuleCode, what: string): RuleViolation =>
  violation(code, `${meta.name}: ${what}`, [meta.name]);

const isShare = (value: unknown, max = Number.POSITIVE_INFINITY): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;

const DIMENSION = /^[A-Za-z][\w-]*$/u;

function tierViolations(meta: EvalSuiteMeta): RuleViolation[] {
  return meta.cases.flatMap((written) =>
    written.tier === undefined || isEvalTier(written.tier)
      ? []
      : [bad(meta, "eval.tier-invalid", `case "${written.name}": tier is "core" or "full"`)],
  );
}

function sliceViolations(meta: EvalSuiteMeta): RuleViolation[] {
  return Object.entries(meta.slices ?? {}).flatMap(([dimension, path]): RuleViolation[] => {
    if (!DIMENSION.test(dimension))
      return [
        bad(
          meta,
          "eval.slice-invalid",
          `slice "${dimension}": a dimension is a word (letters, digits, - and _)`,
        ),
      ];
    if (!isSlicePath(path))
      return [
        bad(
          meta,
          "eval.slice-invalid",
          `slice "${dimension}": reads input.<field>, tenant.<field> or execution.<field> — a dotted path of fields`,
        ),
      ];
    // a dimension no case has a value for slices nothing: it would never fail, silently
    const has = meta.cases.some((written) =>
      cohortsOf(
        { slices: { [dimension]: path }, tenant: meta.tenant, execution: meta.execution },
        written,
      ).some((cohort) => cohort.startsWith(`${dimension}:`) && cohort !== `${dimension}:_unset`),
    );
    return has
      ? []
      : [
          bad(
            meta,
            "eval.slice-empty",
            `slice "${dimension}" (${path}): no case has a value there`,
          ),
        ];
  });
}

function paretoViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const { pareto } = meta;
  if (pareto === undefined) return [];
  const found: RuleViolation[] = [];
  for (const [name, value] of Object.entries(pareto)) {
    const cap = name === "maxRetryRate" ? 1 : Number.POSITIVE_INFINITY;
    if (!isShare(value, cap))
      found.push(
        bad(
          meta,
          "eval.pareto-invalid",
          `pareto.${name} is a share from 0${name === "maxRetryRate" ? " to 1" : ""}, got ${String(value)}`,
        ),
      );
  }
  if (pareto.maxCostDelta !== undefined && pareto.maxTokenDelta === undefined)
    found.push(
      bad(
        meta,
        "eval.pareto-token-twin",
        "pareto.maxCostDelta needs maxTokenDelta beside it: a provider with no prices never moves the cost",
      ),
    );
  return found;
}

function floorViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const tolerance =
    meta.sliceTolerance === undefined || isShare(meta.sliceTolerance, 1)
      ? []
      : [
          bad(
            meta,
            "eval.tolerance-invalid",
            `sliceTolerance is a share from 0 to 1, got ${String(meta.sliceTolerance)}`,
          ),
        ];
  const floor = Object.entries(meta.ratchetNoiseFloor ?? {}).flatMap(([name, value]) =>
    isShare(value)
      ? []
      : [
          bad(
            meta,
            "eval.ratchet-floor-invalid",
            `ratchetNoiseFloor.${name} is a share from 0, got ${String(value)}`,
          ),
        ],
  );
  const drift =
    meta.driftMinSamples === undefined ||
    (Number.isSafeInteger(meta.driftMinSamples) &&
      meta.driftMinSamples >= DEFAULT_DRIFT_MIN_SAMPLES)
      ? []
      : [
          bad(
            meta,
            "eval.drift-min-samples-invalid",
            `driftMinSamples is a whole number from ${String(DEFAULT_DRIFT_MIN_SAMPLES)}, got ${String(meta.driftMinSamples)}`,
          ),
        ];
  return [...tolerance, ...floor, ...drift];
}

/** The holdout of a suite (#1468): a digest-pinned reference, a threshold from 0 to 1, a budget of whole queries from 1 (`[eval.holdout-invalid]`). */
function holdoutViolations(meta: EvalSuiteMeta): RuleViolation[] {
  const found: RuleViolation[] = [];
  if (
    meta.holdoutReference !== undefined &&
    parseHoldoutReference(meta.holdoutReference) === undefined
  )
    found.push(
      bad(
        meta,
        "eval.holdout-invalid",
        "holdoutReference is holdout:sha256:<hex> or <scheme>://<uri>@sha256:<hex> — a content digest, never a name that can move",
      ),
    );
  if (meta.holdoutMaxGap !== undefined && !isHoldoutMaxGap(meta.holdoutMaxGap))
    found.push(
      bad(
        meta,
        "eval.holdout-invalid",
        `holdoutMaxGap is a share from 0 to 1, got ${String(meta.holdoutMaxGap)}`,
      ),
    );
  if (meta.holdoutBudget !== undefined && !isHoldoutBudget(meta.holdoutBudget))
    found.push(
      bad(
        meta,
        "eval.holdout-invalid",
        `holdoutBudget is a whole number from 1, got ${String(meta.holdoutBudget)}`,
      ),
    );
  return found;
}

/** Every violation of a suite's tiers, slices, tolerance, Pareto budgets, noise floor, drift minimum and holdout. */
export function policyViolations(meta: EvalSuiteMeta): RuleViolation[] {
  return [
    ...tierViolations(meta),
    ...sliceViolations(meta),
    ...paretoViolations(meta),
    ...floorViolations(meta),
    ...holdoutViolations(meta),
  ];
}
