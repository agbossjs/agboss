import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
} from "../../infrastructure/execution-history.repository.js";
import { routeSignatureOf } from "../../infrastructure/execution-history-search.js";
import { Cohorts } from "./mine-cohorts.js";
import { signalsOf, type Signal } from "./mine-signals.js";
import { untrustedTextsOf } from "./mine-texts.js";
import {
  MINE_REPORT_KIND,
  MINE_REPORT_SCHEMA_VERSION,
  MiningBucket,
  perBucket,
  type MinedCluster,
  type MiningOptions,
  type MiningReport,
} from "./mine-types.js";

/** What a cluster keeps of its sample beyond the report: what a draft is made of. */
export interface ClusterSample {
  readonly record: ExecutionHistoryRecord;
  readonly signal: Signal;
}

/** A cluster while it gathers. */
interface Gathering {
  readonly cluster: Omit<MinedCluster, "count" | "firstSeen" | "lastSeen"> & {
    count: number;
    firstSeen: string;
    lastSeen: string;
  };
  readonly sample: ClusterSample;
}

const DEFAULT_ABANDONED_AFTER = 24 * 60 * 60 * 1000;

/** The thread of a record. */
const threadKeyOf = (record: ExecutionHistoryRecord): string =>
  `${record.tenantId}\u0000${record.threadId}`;

/**
 * Mines kept executions for the five buckets of signal (#1030), one record at a time, in the order
 * of their start (what the history's `query` and `agboss executions export` give). Nothing is
 * kept but what the clusters and the cohorts need: a thread rests in memory only while its latest
 * turn is paused.
 */
export class Miner {
  readonly #options: MiningOptions;
  readonly #gathering = new Map<string, Gathering>();
  readonly #executions = new Map<MiningBucket, number>();
  readonly #cohorts = new Cohorts();
  readonly #resting = new Map<string, ExecutionHistoryRecord>();
  #records = 0;
  #compacted = 0;

  constructor(options: MiningOptions) {
    this.#options = options;
  }

  /**
   * Takes one record; its judge-human disagreements are handed to `onDisagreement`. A record whose
   * payloads were compacted (#865) holds no steps, tool calls or contexts to read a signal from: it is
   * skipped and counted (`skippedCompacted`), never read as a clean execution.
   */
  add(
    record: ExecutionHistoryRecord,
    onDisagreement?: (record: ExecutionHistoryRecord, signal: Signal) => void,
  ): void {
    if (record.payloadCompacted === true) {
      this.#compacted += 1;
      return;
    }
    this.#records += 1;
    const signals = signalsOf(record);
    const buckets = new Set(signals.map((signal) => signal.bucket));
    for (const bucket of buckets)
      this.#executions.set(bucket, (this.#executions.get(bucket) ?? 0) + 1);
    for (const signal of signals) {
      this.#gather(record, signal);
      if (signal.bucket === MiningBucket.JudgeHumanDisagreement) onDisagreement?.(record, signal);
    }
    this.#cohorts.vote({
      workflow: record.workflow.name,
      routeSignature: routeSignatureOf(record.path),
      route: record.path,
      executionId: record.executionId,
      startedMilliseconds: Date.parse(record.startedAt),
      buckets,
    });
    this.#thread(record);
  }

  /** The report: clusters by size, the abandoned threads among them. */
  report(): MiningReport {
    this.#abandoned();
    const clusters = [...this.#gathering.values()].map((one) => one.cluster);
    const buckets = perBucket((bucket) => ({
      executions: this.#executions.get(bucket) ?? 0,
      clusters: clusters
        .filter((cluster) => cluster.bucket === bucket)
        .sort(
          (left, right) =>
            right.count - left.count ||
            left.workflow.localeCompare(right.workflow) ||
            left.signal.localeCompare(right.signal) ||
            left.routeSignature.localeCompare(right.routeSignature),
        ),
    }));
    return {
      kind: MINE_REPORT_KIND,
      schemaVersion: MINE_REPORT_SCHEMA_VERSION,
      records: this.#records,
      skippedCompacted: this.#compacted,
      buckets,
      intentChangeProposals: this.#cohorts.proposals(this.#options),
    };
  }

  /** The sample of every cluster of the buckets, for the drafts. */
  samples(buckets: ReadonlySet<MiningBucket>): readonly ClusterSample[] {
    return [...this.#gathering.values()]
      .filter((one) => buckets.has(one.cluster.bucket))
      .map((one) => one.sample);
  }

  #gather(record: ExecutionHistoryRecord, signal: Signal): void {
    const routeSignature = routeSignatureOf(record.path);
    const key = [signal.bucket, record.workflow.name, routeSignature, signal.signal].join("\u0000");
    const found = this.#gathering.get(key);
    if (found !== undefined) {
      found.cluster.count += 1;
      if (record.startedAt < found.cluster.firstSeen) found.cluster.firstSeen = record.startedAt;
      if (record.startedAt > found.cluster.lastSeen) found.cluster.lastSeen = record.startedAt;
      return;
    }
    const texts = this.#options.showText === true ? untrustedTextsOf(record) : undefined;
    this.#gathering.set(key, {
      cluster: {
        bucket: signal.bucket,
        signal: signal.signal,
        workflow: record.workflow.name,
        routeSignature,
        route: record.path,
        count: 1,
        firstSeen: record.startedAt,
        lastSeen: record.startedAt,
        sample: {
          tenantId: record.tenantId,
          executionId: record.executionId,
          ...(texts === undefined ? {} : { texts }),
        },
      },
      sample: { record, signal },
    });
  }

  /** A thread rests while its latest turn is paused; a later turn takes it off. */
  #thread(record: ExecutionHistoryRecord): void {
    const key = threadKeyOf(record);
    const resting = this.#resting.get(key);
    if (resting !== undefined && resting.startedAt > record.startedAt) return;
    if (record.status === ExecutionHistoryStatus.Paused) this.#resting.set(key, record);
    else this.#resting.delete(key);
  }

  /** The threads still resting after the grace, as clusters of the abandonment bucket. */
  #abandoned(): void {
    const after = this.#options.abandonedAfterMilliseconds ?? DEFAULT_ABANDONED_AFTER;
    const limit = this.#options.now.getTime() - after;
    for (const record of this.#resting.values())
      if (Date.parse(record.startedAt) <= limit)
        this.#gather(record, { bucket: MiningBucket.Abandonment, signal: "paused-unanswered" });
    this.#executions.set(
      MiningBucket.Abandonment,
      [...this.#gathering.values()].reduce(
        (sum, one) =>
          sum + (one.cluster.bucket === MiningBucket.Abandonment ? one.cluster.count : 0),
        0,
      ),
    );
    this.#resting.clear();
  }
}
