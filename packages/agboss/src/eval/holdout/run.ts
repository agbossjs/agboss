import { randomUUID } from "node:crypto";
import { SignerRole, type VerifiedRegistry } from "../../trust/registry.js";
import {
  appendHoldoutRecord,
  readHoldoutState,
  type ChainAccess,
  type HoldoutSigner,
  type NextPlace,
} from "./append.js";
import { signedBundleOf, type HoldoutCase } from "./bundle.js";
import { queriesUsedOf } from "./chain.js";
import { budgetOf, queriesLeftOf } from "./budget.js";
import { holdoutReportOf, isPassRate, type HoldoutReport, type PassRate } from "./gap.js";
import { canRunHoldout } from "./protected-ref.js";
import { parseHoldoutReference } from "./reference.js";
import { HoldoutRefusal, HoldoutUnavailableError } from "./refusal.js";
import { monthOf, type QueryPayload } from "./records.js";
import type { HoldoutStore } from "./store.js";

/**
 * One holdout run of one suite (#1468, decision 127) — the function the `eval` stage of `gate run` calls. The order is the
 * trust model: the predicate first, from the process's own environment, before any read of the store; then the signed state
 * and the pinned reference; then the budget, which is spent (a signed `query` record, opened) before a single hidden case runs,
 * so a run that dies still counted; then the hidden cases, whose per-case results never leave `evaluate`; then the gap and the
 * verdict, signed (the record's close). What comes back is the gap, the threshold and the verdict.
 */
export interface HoldoutRun {
  /** The trigger of the gate that asks: only `release` and `schedule` may. */
  readonly trigger: string;
  /** The process's own environment: never the project's `.env`. */
  readonly env: NodeJS.ProcessEnv;
  readonly suite: string;
  /** The `holdoutReference` the suite pins in git. */
  readonly holdoutReference: string;
  /** `AGBOSS_HOLDOUT_STORE`'s store; none is a refusal. */
  readonly store: HoldoutStore | undefined;
  readonly registry: VerifiedRegistry;
  readonly mode: ChainAccess["mode"];
  readonly pin?: ChainAccess["pin"];
  /** The monthly budget of the suite: its own, else the project's, else the default. */
  readonly budget: { readonly suite?: number | undefined; readonly project?: number | undefined };
  readonly holdoutMaxGap: number;
  /** The visible pass rate of the same run, from the figures that gate on it. */
  readonly visible: PassRate;
  /** The hash of the judges that score the hidden cases. */
  readonly holdoutJudgeHash: string;
  /** CI's own key, an attester of the registry. */
  readonly attester: HoldoutSigner;
  /**
   * Runs the hidden cases and says only how many passed. It is the one place a case is in memory: what it throws is never
   * reported, only that it failed.
   */
  readonly evaluate: (cases: readonly HoldoutCase[]) => Promise<PassRate>;
  /** The clock of the run: the month a query counts in, and the time its records carry. */
  readonly now: () => Date;
}

const refuse = (reason: HoldoutRefusal): never => {
  throw new HoldoutUnavailableError({ reason });
};

/** The attester of the registry whose fingerprint `signer` is: an active one, or the run is refused. */
function checkAttester(registry: VerifiedRegistry, signer: HoldoutSigner): void {
  const held = [...registry.signers.values()].find(
    (one) => one.key.fingerprint === signer.fingerprint,
  );
  if (held?.role !== SignerRole.Attester || held.status !== "active")
    refuse(HoldoutRefusal.NoAttester);
}

/** The hidden cases, read from the store and held to the digest in the reference and the surface hashes the custodian signed. */
async function hiddenCasesOf(
  store: HoldoutStore,
  digest: string,
  signed: readonly { readonly id: string; readonly surfaceHash: string }[],
): Promise<readonly HoldoutCase[]> {
  let text: string | undefined;
  try {
    text = await store.readBundle(digest);
  } catch {
    return refuse(HoldoutRefusal.StoreFailed);
  }
  const bundle = signedBundleOf(text, digest, signed);
  return bundle === undefined ? refuse(HoldoutRefusal.BundleInvalid) : bundle.cases;
}

/** Runs the hidden cases; any failure is `run-failed`, with nothing of what failed. */
async function hiddenRateOf(run: HoldoutRun, cases: readonly HoldoutCase[]): Promise<PassRate> {
  let rate: PassRate | undefined;
  try {
    rate = await run.evaluate(cases);
  } catch {
    // a message of a failed hidden run may quote a case: only the fact that it failed leaves here
    return refuse(HoldoutRefusal.RunFailed);
  }
  return isPassRate(rate) && rate.total === cases.length ? rate : refuse(HoldoutRefusal.RunFailed);
}

/** What the run is held to before anything of the store is read: where it runs, that a store and a reference and an attester are given. */
function admitted(run: HoldoutRun): { readonly store: HoldoutStore; readonly digest: string } {
  if (!canRunHoldout(run.trigger, run.env)) return refuse(HoldoutRefusal.NotProtected);
  if (run.store === undefined) return refuse(HoldoutRefusal.NoStore);
  const reference = parseHoldoutReference(run.holdoutReference);
  if (reference === undefined) return refuse(HoldoutRefusal.ReferenceInvalid);
  checkAttester(run.registry, run.attester);
  return { store: run.store, digest: reference.digest };
}

/** The payload of a query record of this run: its `open` before the cases run, its `close` with the gap and the verdict. */
const queryOf = (
  run: HoldoutRun,
  queryId: string,
  place: NextPlace,
  how: { readonly month: string; readonly outcome?: HoldoutReport },
): QueryPayload => ({
  ...place,
  suite: run.suite,
  kind: "query",
  phase: how.outcome === undefined ? "open" : "close",
  queryId,
  month: how.month,
  holdoutReference: run.holdoutReference,
  holdoutJudgeHash: run.holdoutJudgeHash,
  ...(how.outcome === undefined
    ? {}
    : { holdoutGap: how.outcome.gap, verdict: how.outcome.verdict }),
});

/**
 * Spends the run's query: the signed `open`, before a hidden case runs. The state is read again on every attempt, because
 * another suite's run may have spent the month's budget since the last read. Returns the month the query counts in.
 */
async function openQuery(access: ChainAccess, run: HoldoutRun, queryId: string): Promise<string> {
  const budget = budgetOf(run.budget.suite, run.budget.project);
  const { record } = await appendHoldoutRecord(access, run.attester, (state, place) => {
    const month = monthOf(place.timestamp);
    if (queriesLeftOf(budget, queriesUsedOf(state.suites.get(run.suite), month)) === 0)
      return refuse(HoldoutRefusal.BudgetExhausted);
    return queryOf(run, queryId, place, { month });
  });
  return monthOf(record.timestamp);
}

/**
 * Runs the holdout of a suite. Throws `HoldoutUnavailableError` (`eval.holdout-unavailable`, exit 8) for every refusal; returns
 * the report otherwise — a `fail` verdict is `[eval.holdout-gap]`, exit 5, which the stage raises from it.
 */
export async function runHoldout(run: HoldoutRun): Promise<HoldoutReport> {
  const { store, digest } = admitted(run);
  const access: ChainAccess = {
    store,
    registry: run.registry,
    mode: run.mode,
    // a chain cut back to an older state resets a budget: where a hidden case may run, the head is pinned
    requirePin: true,
    pin: run.pin,
    now: run.now,
  };
  const signed = (await readHoldoutState(access)).suites
    .get(run.suite)
    ?.sets.get(run.holdoutReference);
  if (signed === undefined) return refuse(HoldoutRefusal.ReferenceInvalid);
  const cases = await hiddenCasesOf(store, digest, signed);
  const queryId = randomUUID();
  const month = await openQuery(access, run, queryId);
  const outcome = holdoutReportOf(
    run.suite,
    run.visible,
    await hiddenRateOf(run, cases),
    run.holdoutMaxGap,
  );
  await appendHoldoutRecord(access, run.attester, (_state, place) =>
    queryOf(run, queryId, place, { month, outcome }),
  );
  return outcome;
}
