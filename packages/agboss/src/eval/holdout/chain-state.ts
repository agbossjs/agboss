import type { CustodianPayload, SignedCase } from "./records.js";

/**
 * What the replay of the holdout's chain builds (#1468): the findings, the state of each suite as the replay holds it while it
 * runs (`Mutable`) and as it leaves it (`SuiteState`), and the whole of it (`HoldoutState`).
 */

/** Stable codes of what a verification finds. */
export enum HoldoutCode {
  Malformed = "holdout.record-malformed",
  Sequence = "holdout.sequence-broken",
  Chain = "holdout.chain-broken",
  RecordId = "holdout.record-id",
  Registry = "holdout.registry-mismatch",
  UnknownSigner = "holdout.signer-unknown",
  WrongRole = "holdout.signer-role",
  SignerInactive = "holdout.signer-inactive",
  SignerRetired = "holdout.signer-retired",
  Signature = "holdout.signature-invalid",
  SignatureLevel = "holdout.signature-level",
  Time = "holdout.time-invalid",
  Set = "holdout.set-invalid",
  Query = "holdout.query-invalid",
  Rollback = "holdout.rollback",
  Unpinned = "holdout.unpinned",
}

/** One thing a verification found: a code, the record's sequence number where there is one, and words with no value in them. */
export interface HoldoutFinding {
  readonly code: HoldoutCode;
  readonly seq?: number;
  readonly message: string;
}

export const finding = (code: HoldoutCode, message: string, seq?: number): HoldoutFinding => ({
  code,
  message: `[${code}] ${message}`,
  ...(seq === undefined ? {} : { seq }),
});

/** A hidden run of a suite once it was closed: of which set, when, and how it ended. */
export interface ClosedRun {
  readonly reference: string;
  /** The time of the `close` record, in ms. */
  readonly at: number;
  readonly verdict: "pass" | "fail" | undefined;
}

/** The state of one suite's set. */
export interface SuiteState {
  /** The sets in force: every one published and not retired, by reference. */
  readonly sets: ReadonlyMap<string, readonly SignedCase[]>;
  /** The reference of the newest custodian record, and its cases. */
  readonly latestReference: string;
  readonly latestItems: readonly SignedCase[];
  /** The time of the newest custodian record, and of the first one. */
  readonly changedAt: string;
  readonly publishedAt: string;
  /** Replacements the custodian still owes after burns. */
  readonly owed: number;
  /** The opaque ids of the cases burned so far. */
  readonly burned: readonly string[];
  /** The runs by UTC month: the ids of the queries opened, which the budget counts. */
  readonly queries: ReadonlyMap<string, ReadonlySet<string>>;
  /** The closed runs, oldest first. */
  readonly runs: readonly ClosedRun[];
}

/** A suite's state while the replay runs. */
export interface Mutable {
  sets: Map<string, readonly SignedCase[]>;
  latestReference: string;
  latestItems: readonly SignedCase[];
  changedAt: string;
  publishedAt: string;
  owed: number;
  burned: string[];
  /** Every reference ever published, retired or not: a burned set is never published again. */
  everPublished: Set<string>;
  queries: Map<string, Set<string>>;
  /** The queries opened and not closed yet, by id: the reference and month they were opened for. */
  open: Map<string, { readonly reference: string; readonly month: string }>;
  closed: Set<string>;
  runs: ClosedRun[];
}

/** The suites' states, one per suite, the way replay builds them. */
export type Suites = Map<string, Mutable>;

/** A suite that has just had its first record, a publication. */
export const freshState = (first: CustodianPayload): Mutable => ({
  sets: new Map(),
  latestReference: first.holdoutReference,
  latestItems: first.items,
  changedAt: first.timestamp,
  publishedAt: first.timestamp,
  owed: 0,
  burned: [],
  everPublished: new Set(),
  queries: new Map(),
  open: new Map(),
  closed: new Set(),
  runs: [],
});

/** The state of a suite as the module exposes it. */
export const frozen = (state: Mutable): SuiteState => ({
  sets: new Map(state.sets),
  latestReference: state.latestReference,
  latestItems: state.latestItems,
  changedAt: state.changedAt,
  publishedAt: state.publishedAt,
  owed: state.owed,
  burned: [...state.burned],
  queries: new Map([...state.queries].map(([month, ids]) => [month, new Set(ids)])),
  runs: [...state.runs],
});
