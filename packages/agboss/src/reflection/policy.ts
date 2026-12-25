import type { Class } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { shownValueOf } from "../core/shown-value.js";
import type { ReflectionRuleCode } from "../graph/extra-rule-codes.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { days, hours, minutes, Ttl, type Milliseconds } from "../units/index.js";
import type { ReflectionLiveJudge } from "./live-judges.js";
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
  /** How long a pause without a reminder may wait before it is counted as stalled; one with a reminder is at the reminder. Default `hours(24)`. */
  readonly stalledPauseAfter?: Milliseconds | undefined;
  /**
   * How long after its end a kept run is left to the instance it ended on: an instance that starts records it again only then, so the
   * instance that knows more of the run writes first. Up to a day. Default `minutes(10)`.
   */
  readonly repeatAfter?: Milliseconds | undefined;
  /**
   * The judges `ReflectionService.scoreSample` may score kept runs with, each for one workflow. Default none: then it refuses. Naming
   * one costs nothing: a judge runs only when `scoreSample` is called.
   */
  readonly judges?: readonly ReflectionLiveJudge[] | undefined;
  /**
   * How long an instance that scores a run keeps it to itself, renewed while its judge works; when it died, another takes the run over
   * then, and pays for the verdict again. Up to a day. Default `minutes(10)`.
   */
  readonly scoreLease?: Milliseconds | undefined;
  /**
   * How long after its calibration a judge's certificate lets it score. Default none: a certificate ends when the judge's prompt, threshold or
   * model does. Set it when the model is a name its provider may move to another version without a word.
   */
  readonly maxCertificateAge?: Milliseconds | undefined;
}

const WINDOW_MS: ReadonlyMap<unknown, number> = new Map([
  ["1h", 3_600_000],
  ["1d", 86_400_000],
]);
/** The widest bucket there is: how long before a window its first bucket may start. */
export const WIDEST_BUCKET_MS = Math.max(...WINDOW_MS.values());
const LARGEST_RESERVOIR = 200;
/** Ten years: a longer one is a mistake of units, and a much longer one gives an expiry no `Date` holds. */
const LONGEST_TTL = days(3650);
const DEFAULTS = {
  rollupTtl: days(30),
  bucketWindow: "1h",
  anomalyReservoirPerBucket: 25,
  anomalyTtl: days(14),
  stalledPauseAfter: hours(24),
  repeatAfter: minutes(10),
  scoreLease: minutes(10),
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

/** What `scoreSample` runs with. */
const scoringOf = (policy: ReflectionPolicyConfig): ReflectionSettings["scoring"] => ({
  judges: policy.judges ?? [],
  leaseMs: policy.scoreLease ?? DEFAULTS.scoreLease,
  ...(policy.maxCertificateAge === undefined
    ? {}
    : { maxCertificateAgeMs: policy.maxCertificateAge }),
});

/** How many anomaly samples are kept, and for how long. */
const samplesOf = (
  policy: ReflectionPolicyConfig,
): Pick<ReflectionSettings, "anomalyTtlMs" | "anomalyReservoirPerBucket"> => ({
  anomalyTtlMs: policy.anomalyTtl ?? DEFAULTS.anomalyTtl,
  anomalyReservoirPerBucket: policy.anomalyReservoirPerBucket ?? DEFAULTS.anomalyReservoirPerBucket,
});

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
    ...samplesOf(policy),
    stalledPauseAfterMs: policy.stalledPauseAfter ?? DEFAULTS.stalledPauseAfter,
    repeatAfterMs: policy.repeatAfter ?? DEFAULTS.repeatAfter,
    scoring: scoringOf(policy),
  };
}

const isFiniteTtl = (value: unknown): boolean =>
  typeof value === "number" && value > 0 && value <= LONGEST_TTL;

/** Shorter than the kept runs are repeated for, so none is left for good. */
const LONGEST_REPEAT_WINDOW = hours(24);

const isRepeatWindow = (value: unknown): boolean =>
  typeof value === "number" && value >= 0 && value <= LONGEST_REPEAT_WINDOW;

const isScoreLease = (value: unknown): boolean =>
  typeof value === "number" && value > 0 && value <= hours(24);

const isReservoir = (value: unknown): boolean =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= LARGEST_RESERVOIR;

/** One setting's rule: whether a value given is right, the code it breaks and what it was to be. */
interface SettingRule {
  readonly field: Exclude<keyof ReflectionPolicyConfig, "enabled" | "judges">;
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
  {
    field: "stalledPauseAfter",
    isValid: isFiniteTtl,
    code: "reflection.invalid-duration",
    expected:
      "a duration of at most ten years — Reflection.periodic({ stalledPauseAfter: hours(24) })",
  },
  {
    field: "repeatAfter",
    isValid: isRepeatWindow,
    code: "reflection.invalid-duration",
    expected: "a duration of at most a day — Reflection.periodic({ repeatAfter: minutes(10) })",
  },
  {
    field: "scoreLease",
    isValid: isScoreLease,
    code: "reflection.invalid-duration",
    expected:
      "a duration above 0 and of at most a day — Reflection.periodic({ scoreLease: minutes(10) })",
  },
  {
    field: "maxCertificateAge",
    isValid: isFiniteTtl,
    code: "reflection.invalid-duration",
    expected:
      "a duration of at most ten years — Reflection.periodic({ maxCertificateAge: days(90) }); left out, a certificate does not age",
  },
];

const isJudge = (value: unknown): value is Class =>
  typeof value === "function" && componentOf(value)?.kind === "judge";

/** Every judge is a `@Judge` class for a workflow of the application, named once for it. */
function judgeViolations(
  application: string,
  judges: readonly Partial<ReflectionLiveJudge>[],
  workflows: readonly Class[],
): readonly RuleViolation[] {
  const seen = new Map<unknown, Set<unknown>>();
  return judges.flatMap(({ workflow, judge }) => {
    const named = seen.get(workflow) ?? new Set();
    seen.set(workflow, named);
    const problem = [
      [isJudge(judge), "names a judge that is no @Judge class"],
      [
        workflow !== undefined && workflows.includes(workflow),
        "names a judge for a workflow it does not run",
      ],
      [!named.has(judge), "names a judge twice for one workflow"],
    ].find(([isRight]) => isRight === false)?.[1];
    named.add(judge);
    if (problem === undefined) return [];
    const message = `its reflection ${String(problem)} — Reflection.periodic({ judges: [{ workflow, judge, certificate }] })`;
    return [violation("reflection.invalid-judge", message, [application])];
  });
}

/** The policy's rules: the rollups and samples are bounded in time and number, whoever wrote the policy (a profile, a JS caller). */
export function reflectionPolicyViolations(
  application: string,
  policy: ReflectionPolicyConfig | undefined,
  workflows: readonly Class[] = [],
): readonly RuleViolation[] {
  const settings = RULES.flatMap(({ field, isValid, code, expected }) => {
    const value: unknown = policy?.[field];
    if (value === undefined || isValid(value)) return [];
    const message = `its reflection ${field} is ${shownValueOf(value)}, not ${expected}`;
    return [violation(code, message, [application])];
  });
  return [...settings, ...judgeViolations(application, policy?.judges ?? [], workflows)];
}
