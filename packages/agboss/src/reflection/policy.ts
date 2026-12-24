import { shownValueOf } from "../core/shown-value.js";
import type { ReflectionRuleCode } from "../graph/extra-rule-codes.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { days, Ttl, type Milliseconds } from "../units/index.js";
import type { ReflectionSettings } from "./run-facts.js";

/** What an application records for reflection and how long it keeps it (#1664): the policy, its rules and what it resolves to. */

/** The width of a rollup's bucket. */
export type ReflectionBucketWindow = "1h" | "1d";

/** The reflection policy of an application, as `Reflection.periodic(...)` or `Reflection.disabled()` makes it. */
export interface ReflectionPolicyConfig {
  readonly enabled: boolean;
  /** How long a rollup is kept: a duration, or `Ttl.None`, which disables the rollups. Default `days(30)`. */
  readonly rollupTtl?: Milliseconds | Ttl.None | undefined;
  /** Default `"1h"`. */
  readonly bucketWindow?: ReflectionBucketWindow | undefined;
  /** The samples kept per tenant, workflow and kind: a whole number from 0 (keeps none) to 200. Default 25. */
  readonly anomalyReservoirPerBucket?: number | undefined;
  /** How long a sample is kept, also when `historyTtl` has removed its run. Default `days(14)`. */
  readonly anomalyTtl?: Milliseconds | undefined;
}

const WINDOW_MS: ReadonlyMap<unknown, number> = new Map([
  ["1h", 3_600_000],
  ["1d", 86_400_000],
]);
const LARGEST_RESERVOIR = 200;
/** Ten years: a longer one is a mistake of units, and a much longer one gives an expiry no `Date` holds. */
const LONGEST_TTL = days(3650);
const DEFAULTS = {
  rollupTtl: days(30),
  bucketWindow: "1h",
  anomalyReservoirPerBucket: 25,
  anomalyTtl: days(14),
} as const;

export const Reflection = {
  /** Records the rollups, at no model cost; what is not given is the default. */
  periodic: (options: Omit<ReflectionPolicyConfig, "enabled"> = {}): ReflectionPolicyConfig => ({
    ...options,
    enabled: true,
  }),
  /** Records nothing. */
  disabled: (): ReflectionPolicyConfig => ({ enabled: false }),
} as const;

/** What the recorder runs with; `undefined` when it records nothing: disabled, or `rollupTtl: Ttl.None`. */
export function reflectionSettingsOf(
  policy: ReflectionPolicyConfig = Reflection.periodic(),
): ReflectionSettings | undefined {
  const rollupTtl = policy.rollupTtl ?? DEFAULTS.rollupTtl;
  const width = WINDOW_MS.get(policy.bucketWindow ?? DEFAULTS.bucketWindow);
  if (!policy.enabled || rollupTtl === Ttl.None || width === undefined) return undefined;
  return {
    bucketWidthMs: width,
    rollupTtlMs: rollupTtl,
    anomalyTtlMs: policy.anomalyTtl ?? DEFAULTS.anomalyTtl,
    anomalyReservoirPerBucket:
      policy.anomalyReservoirPerBucket ?? DEFAULTS.anomalyReservoirPerBucket,
  };
}

const isFiniteTtl = (value: unknown): boolean =>
  typeof value === "number" && value > 0 && value <= LONGEST_TTL;

const isReservoir = (value: unknown): boolean =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= LARGEST_RESERVOIR;

/** One setting's rule: whether a value given is right, the code it breaks and what it was to be. */
interface SettingRule {
  readonly field: Exclude<keyof ReflectionPolicyConfig, "enabled">;
  readonly isValid: (value: unknown) => boolean;
  readonly code: ReflectionRuleCode;
  readonly expected: string;
}

const RULES: readonly SettingRule[] = [
  {
    field: "rollupTtl",
    isValid: (value) => value === Ttl.None || isFiniteTtl(value),
    code: "reflection.unbounded-ttl",
    expected:
      "a duration of at most ten years — Reflection.periodic({ rollupTtl: days(30) }); Ttl.None disables the rollups",
  },
  {
    field: "anomalyTtl",
    isValid: isFiniteTtl,
    code: "reflection.unbounded-ttl",
    expected:
      "a duration of at most ten years — Reflection.periodic({ anomalyTtl: days(14) }); anomalyReservoirPerBucket: 0 keeps no sample",
  },
  {
    field: "anomalyReservoirPerBucket",
    isValid: isReservoir,
    code: "reflection.invalid-reservoir",
    expected: `a whole number from 0 to ${String(LARGEST_RESERVOIR)}`,
  },
  {
    field: "bucketWindow",
    isValid: (value) => WINDOW_MS.has(value),
    code: "reflection.invalid-window",
    expected: '"1h" or "1d"',
  },
];

/** The policy's rules: the rollups and samples are bounded in time and number, whoever wrote the policy (a profile, a JS caller). */
export function reflectionPolicyViolations(
  application: string,
  policy: ReflectionPolicyConfig | undefined,
): readonly RuleViolation[] {
  return RULES.flatMap(({ field, isValid, code, expected }) => {
    const value: unknown = policy?.[field];
    if (value === undefined || isValid(value)) return [];
    const message = `its reflection ${field} is ${shownValueOf(value)}, not ${expected}`;
    return [violation(code, message, [application])];
  });
}
