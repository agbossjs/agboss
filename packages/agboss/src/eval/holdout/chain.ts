import type { VerifiedRegistry } from "../../trust/registry.js";
import { applyQuery, NOT_IN_FORCE, queryProblem } from "./chain-queries.js";
import { applyCustodian, setProblem } from "./chain-sets.js";
import {
  finding,
  frozen,
  HoldoutCode,
  type HoldoutFinding,
  type Suites,
  type SuiteState,
} from "./chain-state.js";
import { linkProblem, signatureProblem, type HoldoutVerifyOptions } from "./chain-links.js";
import { parseHoldoutChain, type HoldoutRecord } from "./records.js";

/**
 * Verification of the holdout's signed state (#1468, decision 127): every record of `agboss.holdout.v1` against the
 * signers' registry (#1467), then the state it replays to — the sets in force, the replacements owed, the runs of each
 * suite by UTC month. A chain that does not verify gives no state at all: it is refused whole, because a record after a
 * forged one cannot be trusted, and a budget counted from part of a chain is a budget that can be reset.
 */

export { HoldoutCode, type HoldoutFinding, type SuiteState } from "./chain-state.js";
export type { HoldoutVerifyOptions } from "./chain-links.js";

/** The chain after verification. */
export interface HoldoutState {
  /** True when the chain verified whole: only then is anything else in the state to be used. */
  readonly ok: boolean;
  readonly findings: readonly HoldoutFinding[];
  readonly records: readonly HoldoutRecord[];
  readonly suites: ReadonlyMap<string, SuiteState>;
  /** The id of the last record and its sequence number: what `AGBOSS_HOLDOUT_CHECKPOINT` pins. */
  readonly head?: { readonly seq: number; readonly recordId: string };
}

/** `AGBOSS_HOLDOUT_CHECKPOINT=<seq>:<recordId>`; text of another shape is a pin no chain meets (fail closed). */
export function holdoutCheckpointOf(text: string): {
  readonly minimumSequence: number;
  readonly minimumHead: string;
} {
  const found = /^(\d{1,15}):(hr-[0-9a-f]{32})$/u.exec(text);
  return found?.[1] === undefined || found[2] === undefined
    ? { minimumSequence: Number.NaN, minimumHead: "malformed" }
    : { minimumSequence: Number(found[1]), minimumHead: found[2] };
}

const failed = (
  findings: readonly HoldoutFinding[],
  records: readonly HoldoutRecord[],
): HoldoutState => ({ ok: false, findings, records, suites: new Map() });

/** The pin's findings after the chain's own. */
function pinFindings(
  records: readonly HoldoutRecord[],
  options: HoldoutVerifyOptions,
): HoldoutFinding[] {
  const { pin } = options;
  if (pin === undefined)
    return options.requirePin === true
      ? [
          finding(
            HoldoutCode.Unpinned,
            "the chain's head is pinned nowhere (AGBOSS_HOLDOUT_CHECKPOINT) and this run requires a pin (CI): a chain cut back would reset the budget",
          ),
        ]
      : [];
  const at = Number.isSafeInteger(pin.minimumSequence) ? pin.minimumSequence : -1;
  return records[at]?.recordId === pin.minimumHead
    ? []
    : [
        finding(
          HoldoutCode.Rollback,
          "the chain does not reach the pinned sequence with the pinned record: it was cut back or replaced",
        ),
      ];
}

/** Checks a record's content against its suite's state and, when it holds, applies it to the state. */
function admit(record: HoldoutRecord, suites: Suites): HoldoutFinding | undefined {
  const state = suites.get(record.suite);
  if (record.kind !== "query") {
    const why = setProblem(record, state);
    if (why !== undefined) return finding(HoldoutCode.Set, why, record.seq);
    applyCustodian(record, state, suites);
    return undefined;
  }
  if (state === undefined) return finding(HoldoutCode.Query, NOT_IN_FORCE, record.seq);
  const why = queryProblem(record, state);
  if (why !== undefined) return finding(HoldoutCode.Query, why, record.seq);
  applyQuery(record, state);
  return undefined;
}

/** The first thing wrong with the record, in the order of the checks; undefined when it holds and has been applied. */
function problemOf(
  record: HoldoutRecord,
  before: HoldoutRecord | undefined,
  context: {
    readonly registry: VerifiedRegistry;
    readonly options: HoldoutVerifyOptions;
    readonly suites: Suites;
  },
): HoldoutFinding | undefined {
  return (
    linkProblem(record, before, context.registry, context.options) ??
    signatureProblem(record, context.registry, context.options) ??
    admit(record, context.suites)
  );
}

/** Verifies the text of the chain against the registry; with no record the state is empty and fine. */
export function verifyHoldoutChain(
  text: string,
  registry: VerifiedRegistry,
  options: HoldoutVerifyOptions,
): HoldoutState {
  const parsed = parseHoldoutChain(text);
  if (parsed.badLine !== undefined)
    return failed(
      [
        finding(
          HoldoutCode.Malformed,
          `line ${String(parsed.badLine)} of the chain is not a record`,
        ),
      ],
      parsed.records,
    );
  if (
    registry.findings.some((one) => one.severity === "error") ||
    registry.genesisHash === undefined
  )
    return failed(
      [
        finding(
          HoldoutCode.Registry,
          "the signers' registry does not verify, so no holdout record counts",
        ),
      ],
      parsed.records,
    );
  const suites: Suites = new Map();
  let before: HoldoutRecord | undefined;
  for (const record of parsed.records) {
    const problem = problemOf(record, before, { registry, options, suites });
    if (problem !== undefined) return failed([problem], parsed.records);
    before = record;
  }
  const pinned = pinFindings(parsed.records, options);
  if (pinned.length > 0) return failed(pinned, parsed.records);
  return {
    ok: true,
    findings: [],
    records: parsed.records,
    suites: new Map([...suites].map(([suite, state]) => [suite, frozen(state)])),
    ...(before === undefined ? {} : { head: { seq: before.seq, recordId: before.recordId } }),
  };
}

/** The runs of a suite counted against a month's budget: every query opened, finished or not. */
export const queriesUsedOf = (state: SuiteState | undefined, month: string): number =>
  state?.queries.get(month)?.size ?? 0;
