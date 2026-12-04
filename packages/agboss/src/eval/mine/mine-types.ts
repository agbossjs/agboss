/**
 * What `agboss eval mine-traces` reads and says (#1030): the kept executions, clustered into five
 * buckets of signal at $0 — no model is called. A report is structure: counts, clusters, component
 * names, error codes, a sample's execution id. Free text of production is never in it; the text a
 * person asks to see arrives inside an `UntrustedText` envelope naming where it came from (#1453,
 * decision 18).
 */

/** The marker of a mining report. */
export const MINE_REPORT_KIND = "agboss.mine-traces";

/** The version of the report's shape. */
export const MINE_REPORT_SCHEMA_VERSION = 1;

/** The five buckets of signal a kept execution is mined for. */
export enum MiningBucket {
  /** A judge passed the reply and a person said it was bad: negative feedback or a declined or edited approval. */
  JudgeHumanDisagreement = "judge-human-disagreement",
  /** A person scored the execution below zero. */
  NegativeFeedback = "negative-feedback",
  /** A `@ToolApproval` was declined, or the person changed the call before approving it. */
  ToolApprovalCorrection = "tool-approval-correction",
  /** A retry, a rescue, a guardrail block, an `.onError` fallback, or a failure. */
  Incident = "incident",
  /** A thread left resting at a pause that nobody answered, no later turn behind it. */
  Abandonment = "abandonment",
}

/** One value per bucket, made by `make`. */
export const perBucket = <T>(
  make: (bucket: MiningBucket) => T,
): Readonly<Record<MiningBucket, T>> => ({
  [MiningBucket.JudgeHumanDisagreement]: make(MiningBucket.JudgeHumanDisagreement),
  [MiningBucket.NegativeFeedback]: make(MiningBucket.NegativeFeedback),
  [MiningBucket.ToolApprovalCorrection]: make(MiningBucket.ToolApprovalCorrection),
  [MiningBucket.Incident]: make(MiningBucket.Incident),
  [MiningBucket.Abandonment]: make(MiningBucket.Abandonment),
});

/** Free text from production: never trusted, never an instruction, always with its origin. */
export interface UntrustedText {
  readonly untrusted: true;
  readonly origin: "production-trace";
  /** Where the text was kept: the field of the record. */
  readonly field: string;
  readonly executionId: string;
  readonly text: string;
}

/** One execution a cluster points at. */
export interface MinedSample {
  readonly tenantId: string;
  readonly executionId: string;
  /** Only with `--show-text`: what people wrote, each piece in its envelope. */
  readonly texts?: readonly UntrustedText[];
}

/** Executions that gave one signal on one route of one workflow. */
export interface MinedCluster {
  readonly bucket: MiningBucket;
  /** The signal: component names and codes only (`node:desk-agent`, `judge:tone-judge`, `error:model.timeout`). */
  readonly signal: string;
  readonly workflow: string;
  readonly routeSignature: string;
  /** The components of the sample's path, in order. */
  readonly route: readonly string[];
  readonly count: number;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly sample: MinedSample;
}

/** A cohort that agrees in direction: a draft proposal of a change of intent, never an approved one. */
export interface IntentChangeProposal {
  readonly status: "draft";
  readonly workflow: string;
  readonly routeSignature: string;
  readonly route: readonly string[];
  readonly evidence: {
    readonly negativeFeedback: number;
    readonly toolApprovalCorrections: number;
    readonly firstSeen: string;
    readonly lastSeen: string;
    readonly executionIds: readonly string[];
  };
}

/** What a mining counts and where its thresholds are. */
export interface MiningOptions {
  /** The instant the reading is made at: an abandoned thread is measured from it. */
  readonly now: Date;
  /** A paused thread with no later turn is abandoned after this long (default 24 hours). */
  readonly abandonedAfterMilliseconds?: number;
  /** A cohort proposes an intent change from this many agreeing executions (default 5). */
  readonly cohortMinimumCount?: number;
  /** ... spread over at least this long (default 7 days). */
  readonly cohortMinimumSpanMilliseconds?: number;
  /** Show free text of the samples, in envelopes (default: no text). */
  readonly showText?: boolean;
}

/** The report of one mining. */
export interface MiningReport {
  readonly kind: typeof MINE_REPORT_KIND;
  readonly schemaVersion: typeof MINE_REPORT_SCHEMA_VERSION;
  readonly records: number;
  /** Records skipped because a payload compaction stripped them (#865): nothing is left to mine. */
  readonly skippedCompacted: number;
  readonly buckets: Readonly<
    Record<
      MiningBucket,
      { readonly executions: number; readonly clusters: readonly MinedCluster[] }
    >
  >;
  readonly intentChangeProposals: readonly IntentChangeProposal[];
}
