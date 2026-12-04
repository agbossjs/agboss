import { requireApplication } from "../../application/application.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { isCodeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { itemIdOf } from "../../trust/surface.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { entryOf, hitOf, isCacheBypassed, judgeGateCacheKey } from "./cache.js";
import { fixtureJudgeOf } from "./fixture-judge.js";
import type { JudgeFixture } from "./fixtures.js";
import type { JudgeGateProfile, JudgeGateReport } from "./gate.js";
import { runJudgeGate } from "./run.js";

/**
 * The Judge Gate over the model judges of one suite (#871): each judge's fixtures run through the
 * application's real judge, unless a reliable verdict for the very same surface and profile is cached
 * and still within `judgeGateTtl`. What is read and written outside (fixtures, the cache's files, the
 * surface hashes the ledger signed) is handed in: this file decides nothing about trust.
 */

/** A model judge of a suite: its class and its record. */
export interface SuiteJudge {
  readonly cls: Class<object>;
  readonly meta: JudgeRecord;
}

/** The judges of the suite that call a model — a declarative judge, or one that injects a judge model. */
export function modelJudgesOf(meta: EvalSuiteMeta): readonly SuiteJudge[] {
  const classes = new Set<Class<object>>([
    ...meta.judges,
    ...meta.cases.flatMap((one) => one.judges ?? []),
  ]);
  return [...classes]
    .map((cls) => ({ cls, meta: checkedJudgeOf("eval judge gate", cls).meta }))
    .filter((one) => !isCodeJudge(one.meta));
}

/** Where verdicts are cached; none: nothing is read and nothing is written. */
export interface JudgeGateStore {
  /** The ttl in milliseconds: `0` bypasses the store. */
  readonly ttlMs: number;
  readonly now: Date;
  readonly read: (key: string) => unknown;
  readonly write: (key: string, entry: unknown) => void;
}

export interface SuiteGateOptions {
  readonly profile: JudgeGateProfile;
  readonly runs?: number;
  readonly fixturesOf: (judge: string) => readonly JudgeFixture[];
  /** The judge's surface hash as the ledger would sign it. */
  readonly surfaceHashOf: (judge: string) => string;
  readonly store?: JudgeGateStore;
}

/** One judge's verdict, and where it came from. */
export interface JudgeGateVerdict {
  readonly judge: string;
  readonly itemId: string;
  readonly report: JudgeGateReport;
  readonly source: "cache" | "run";
  readonly spentUsd: number;
}

/** Gates every model judge of the suite, in order. */
export async function gateSuiteJudges(
  built: BuiltApplication,
  meta: EvalSuiteMeta,
  options: SuiteGateOptions,
): Promise<readonly JudgeGateVerdict[]> {
  const provider =
    meta.modelProvider ??
    requireApplication(built.assembled.application, "judge gate").options.modelProvider;
  const verdicts: JudgeGateVerdict[] = [];
  for (const { cls, meta: record } of modelJudgesOf(meta)) {
    const itemId = itemIdOf.judge(record.name);
    const hash = options.surfaceHashOf(record.name);
    const { store, profile } = options;
    const fixtures = options.fixturesOf(record.name);
    const fixturesDigest = canonicalDigest(fixtures);
    const want = { itemId, surfaceHash: hash, fixturesDigest, profile };
    const key = judgeGateCacheKey(itemId, hash, fixturesDigest, profile);
    const useStore = store !== undefined && !isCacheBypassed(store.ttlMs);
    const cached = useStore ? hitOf(store.read(key), want, store.now, store.ttlMs) : undefined;
    if (cached !== undefined) {
      verdicts.push({ judge: record.name, itemId, report: cached, source: "cache", spentUsd: 0 });
      continue;
    }
    const ran = await runJudgeGate({
      fixtures,
      profile,
      ...(options.runs === undefined ? {} : { runs: options.runs }),
      judgeOnce: fixtureJudgeOf(built, cls, provider),
    });
    const entry = useStore
      ? entryOf(itemId, hash, fixturesDigest, ran.report, store.now)
      : undefined;
    if (entry !== undefined) store?.write(key, entry);
    verdicts.push({
      judge: record.name,
      itemId,
      report: ran.report,
      source: "run",
      spentUsd: ran.spentUsd,
    });
  }
  return verdicts;
}
