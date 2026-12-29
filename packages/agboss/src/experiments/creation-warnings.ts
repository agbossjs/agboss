import { LATENCY_BOUNDS_MS } from "../infrastructure/reflection-rollup-merge.js";
import { isEnded, isSplit } from "./experiment-changes.js";
import type { Monitored } from "./monitored.js";
import type { ExperimentRecord } from "./record.js";
import { hours } from "../units/index.js";
import { ExperimentMode, type CreateExperimentInput } from "./types.js";

/** What the application says about an experiment that its input does not. */
export interface CreationFacts {
  /** The providers the workflow's variants call that declare no `rateLimitPolicy`. */
  readonly ungatedProviders: readonly string[];
  readonly monitored: Monitored;
  /** The splits of the workflow that were there before a split and share its tenants, oldest first (`splitsBefore`). */
  readonly older: readonly ExperimentRecord[];
}

/** The splits of `listed` — oldest first — that stand before `created`: a root goes to the oldest one that covers its tenant. */
export function splitsBefore(
  listed: readonly ExperimentRecord[],
  created: ExperimentRecord,
): readonly ExperimentRecord[] {
  const own = listed.findIndex((one) => one.experimentId === created.experimentId);
  return listed
    .slice(0, own === -1 ? undefined : own)
    .filter((one) => isSplit(created) && isSplit(one) && !isEnded(one));
}

/** Which older splits take the roots a new one asks for: the oldest that covers all its tenants takes them all, else each its tenant's. */
function takenBy(
  { workflow, tenantScope }: CreateExperimentInput,
  older: readonly ExperimentRecord[],
): readonly string[] {
  const whole = older.find((one) => one.tenantScope === "*" || one.tenantScope === tenantScope);
  if (whole !== undefined) {
    // an experiment of every tenant is not named to whoever asked for one tenant's: it may not be theirs to see
    const named =
      whole.tenantScope === tenantScope
        ? `experiment ${whole.experimentId} is older and`
        : "an older experiment of every tenant";
    return [
      `${named} takes every root of ${workflow} this one asks for: it gets none until that one has ended`,
    ];
  }
  return older.map(
    ({ experimentId, tenantScope: tenant }) =>
      `experiment ${experimentId} is older and takes the roots of ${workflow} of tenant ${tenant}: this one gets none of them until that one has ended`,
  );
}

/** What nobody watches. */
const unwatchedOf = ({ monitor, runs, bucketWidthMs = 0 }: Monitored): readonly string[] => {
  if (monitor && runs)
    return bucketWidthMs > hours(1)
      ? [
          "the reflection rollups are a day wide: how runs go is judged once a day, after midnight UTC — set the width to an hour to be told sooner",
        ]
      : [];
  return [
    monitor
      ? "the application records no reflection rollups: the monitor holds a spend cap and an offline build, and sees nothing of how runs go — watch it, and end it with abort or promote"
      : "no instance runs the monitor: nothing rolls a variant back or promotes it by itself — watch it, and end it with abort or promote",
  ];
};

/** Up to where a latency that was asked for can be compared. */
const latencyBoundOf = ({ guardrails, criteria }: CreateExperimentInput): readonly string[] =>
  guardrails?.maxP95ExecutionLatencyFactor === undefined && criteria?.objective !== "latency"
    ? []
    : [
        `execution times are told apart up to ${String(Math.max(...LATENCY_BOUNDS_MS) / hours(1))} hours: a variant whose p95, or control's, is over that is never promoted (latency-unknown)`,
      ];

/**
 * What whoever creates an experiment is told (#1665): none refuses it. Only queued roots are routed and mirrored; one root is in one
 * split, the oldest that covers its tenant; shadows with no
 * cap spend without an end; a shadow gives way to live calls before the provider's first refusal only where a `rateLimitPolicy`
 * says how much there is; runs of one thread, owner or tenant are not independent of each other.
 */
export function creationWarningsOf(
  input: CreateExperimentInput,
  { ungatedProviders, monitored, older }: CreationFacts,
): readonly string[] {
  const isMirror = input.mode === ExperimentMode.ShadowMirror;
  const hasCap = input.variants.every(
    (variant) =>
      variant.maxSpendUsd !== undefined || input.guardrails?.maxSpendUsdPerVariant !== undefined,
  );
  return [
    `only roots queued with app.enqueue are ${isMirror ? "mirrored" : "routed"}: a direct app.execute stays on control and is in no arm`,
    ...takenBy(input, older),
    ...unwatchedOf(monitored),
    ...latencyBoundOf(input),
    // the cap of a split is the monitor's to hold: without one it would be refused
    ...(hasCap || (!isMirror && !monitored.monitor)
      ? []
      : [
          `a variant has no spend cap (maxSpendUsd, guardrails.maxSpendUsdPerVariant): ${isMirror ? "its shadows are paid for without an end" : "no spend rolls it back"}`,
        ]),
    ...(isMirror
      ? ungatedProviders.map(
          (provider) =>
            `the provider ${provider} has no rateLimitPolicy: a shadow gives way to live calls only after the provider refused one`,
        )
      : []),
    ...(input.stickyBy === "owner" || input.stickyBy === "tenant"
      ? [
          `runs of one ${input.stickyBy} are alike: with few of them the verdict is surer than it should be`,
        ]
      : []),
  ];
}
