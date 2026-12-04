import { createHash } from "node:crypto";
import type { ExecutionHistoryRecord } from "../../infrastructure/execution-history.repository.js";
import {
  EVAL_DRAFTS_KIND,
  EVAL_DRAFTS_SCHEMA_VERSION,
  EvalDraftSource,
  type EvalDraft,
  type EvalDraftsFile,
} from "../seed/draft.js";
import { surrogatedSeedDraft } from "../case-surrogates.js";
import type { Surrogates } from "../../pii/surrogate/index.js";
import { surrogateSaltFingerprint } from "../../pii/surrogate/index.js";
import type { ClusterSample } from "./mine-miner.js";
import type { Signal } from "./mine-signals.js";
import { MiningBucket } from "./mine-types.js";

/** What mining turns into cases: the buckets whose samples are worth a person's review. */
export const DRAFTED_BUCKETS: ReadonlySet<MiningBucket> = new Set([
  MiningBucket.JudgeHumanDisagreement,
  MiningBucket.NegativeFeedback,
  MiningBucket.ToolApprovalCorrection,
  MiningBucket.Incident,
]);

/** A stable pseudonym of an execution: the same execution, the same text, never its id. */
export const pseudonymOf = (tenantId: string, executionId: string): string =>
  createHash("sha256").update(`${tenantId}\u0000${executionId}`).digest("hex").slice(0, 16);

/** What `--promote-drafts` takes. */
export interface DraftOptions {
  /** The suite the drafts are for; the file's name. */
  readonly suite: string;
  /** The workflow they target. */
  readonly target: string;
  /** Put each sample's input in its draft, in an untrusted envelope (default: no production text in a file). */
  readonly withInput?: boolean;
  /**
   * The surrogates of one trace (#885) and the salt they are made under: every draft goes through
   * them, so a file holds synthetic values and never raw or masked text.
   */
  readonly surrogatesOf: (record: ExecutionHistoryRecord) => {
    readonly surrogates: Surrogates;
    readonly salt: string;
  };
}

/** One draft of a mined sample: what was observed on the route, never an expectation, never an approved case. */
function draftOf(sample: ClusterSample, options: DraftOptions): EvalDraft {
  const { record, signal } = sample;
  const { surrogates, salt } = options.surrogatesOf(record);
  const withInput = options.withInput === true;
  const plain: EvalDraft = {
    name: `mined-${signal.bucket}-${pseudonymOf(record.tenantId, record.executionId)}`,
    source: EvalDraftSource.Trace,
    ...(withInput ? { input: record.input } : {}),
    needs: withInput ? [] : ["input"],
  };
  const { draft, synthesizedPiiKinds } = surrogatedSeedDraft(plain, surrogates);
  return {
    ...draft,
    provenance: {
      origin: "production-trace",
      tenantId: record.tenantId,
      executionId: record.executionId,
      workflow: record.workflow.name,
      bucket: signal.bucket,
      signal: signal.signal,
      path: record.path,
      recordedAt: record.startedAt,
      synthesizedPiiKinds,
      surrogateSaltFingerprint: surrogateSaltFingerprint(salt),
    },
    ...(withInput
      ? { input: { untrusted: true, origin: "production-trace", value: draft.input } }
      : {}),
  };
}

/**
 * The drafts file of a mining (#1030, #870): one draft per cluster, each carrying its provenance. A
 * draft gates nothing — until a signature approves it (#1467) it is history that proposes no
 * expectation.
 */
export function draftsOf(samples: readonly ClusterSample[], options: DraftOptions): EvalDraftsFile {
  return {
    kind: EVAL_DRAFTS_KIND,
    schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
    suite: options.suite,
    target: options.target,
    drafts: samples.map((sample) => draftOf(sample, options)),
    unresolved: [],
  };
}

/** The marker of a line of the judge-human disagreements file. */
export const DISAGREEMENT_KIND = "agboss.judge-human-disagreement";

/** One line of the file of pseudonymized judge-human disagreements: who agreed with whom, never a text. */
export function disagreementLineOf(record: ExecutionHistoryRecord, signal: Signal): string {
  const [node = "", judge = ""] = signal.signal.split("/");
  return JSON.stringify({
    kind: DISAGREEMENT_KIND,
    schemaVersion: 1,
    runId: pseudonymOf(record.tenantId, record.executionId),
    workflow: record.workflow.name,
    node,
    judge,
    judgePassed: true,
    humans: signal.humans ?? [],
  });
}
