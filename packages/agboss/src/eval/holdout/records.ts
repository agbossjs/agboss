import { canonicalJson, sha256Hex, withoutKey } from "../../trust/canonical.js";

/**
 * The records of the holdout's signed state (#1468, decision 127): `agboss.holdout.v1`, an append-only chain, one record
 * a line, kept in the holdout store outside git. The custodian's hardware key signs what changes the set — `publish`,
 * `burn`, `rotate`; CI's attester key signs `query`, one holdout run of one suite. A record names cases only by their
 * opaque ids and surface hashes, and a query only by its gap: no case name, input or per-case result is in it.
 */

// Stryker disable next-line StringLiteral: equivalent: a module-level constant is changed before any test runs, and signer and verifier read the same one
export const HOLDOUT_NAMESPACE = "agboss.holdout.v1";

export type CustodianKind = "publish" | "burn" | "rotate";
export type HoldoutKind = CustodianKind | "query";

/** One case of a set as the custodian signed it. */
export interface SignedCase {
  readonly id: string;
  readonly surfaceHash: string;
}

interface RecordBase {
  /** The place in the chain, from 0. */
  readonly seq: number;
  /** The `recordId` of the record before; `null` for the first. */
  readonly previousRecordId: string | null;
  /** The signers' registry this chain is bound to (#1467). */
  readonly registryGenesisHash: string;
  /** The fingerprint of the key that signed. */
  readonly signer: string;
  /** An ISO time, UTC; never before the record before. */
  readonly timestamp: string;
  /** The `@EvalSuite` name: every suite has its own set and its own budget. */
  readonly suite: string;
}

/** What the custodian signs: the new set of a suite, by its reference and its cases' opaque ids and surface hashes. */
export interface CustodianPayload extends RecordBase {
  readonly kind: CustodianKind;
  readonly holdoutReference: string;
  /** The cases of the set, sorted by id. */
  readonly items: readonly SignedCase[];
  /** The references this record takes out of use (a burn takes every set that held the burned case). */
  readonly retires: readonly string[];
  /** Replacements still owed after this record. */
  readonly owed: number;
  /** `burn`: the opaque id of the case that left the set. */
  readonly burnedId?: string;
}

/** What the attester signs: one run of a suite's holdout, opened before it runs and closed with its verdict. */
export interface QueryPayload extends RecordBase {
  readonly kind: "query";
  readonly phase: "open" | "close";
  /** Both records of one run carry it; the budget counts the ids. */
  readonly queryId: string;
  /** The UTC month (`YYYY-MM`) of the timestamp. */
  readonly month: string;
  readonly holdoutReference: string;
  /** The hash of the judges that scored the hidden cases. */
  readonly holdoutJudgeHash: string;
  /** `close`: visible pass rate minus hidden pass rate. */
  readonly holdoutGap?: number;
  readonly verdict?: "pass" | "fail";
}

export type HoldoutPayload = CustodianPayload | QueryPayload;

/** A record as signed: its payload, its id and the signature. */
export type HoldoutRecord<P extends HoldoutPayload = HoldoutPayload> = P & {
  readonly recordId: string;
  readonly signature: string;
};

/** The id of a record: the hash of its payload, so a forged or edited line is told by recomputing it. */
export const holdoutRecordIdOf = (payload: HoldoutPayload): string =>
  `hr-${sha256Hex(canonicalJson(payload)).slice(0, 32)}`;

/** The payload of a record: what the id and the signature were made of. */
export function holdoutPayloadOf(record: HoldoutRecord): HoldoutPayload {
  // the two keys of the signed form leave: what is left is the payload, whichever kind it is
  return withoutKey(withoutKey(record, "recordId"), "signature") as HoldoutPayload;
}

/** The text a signature covers: the payload and the id. */
export const holdoutTextToSign = (payload: HoldoutPayload): string =>
  canonicalJson({ ...payload, recordId: holdoutRecordIdOf(payload) });

/** The text of a record's own signature: the record with the signature left out. */
export const holdoutSignedTextOf = (record: HoldoutRecord): string =>
  canonicalJson(withoutKey(record, "signature"));

/** A payload signed. */
export const holdoutRecordOf = <P extends HoldoutPayload>(
  payload: P,
  signature: string,
): HoldoutRecord<P> => ({
  ...payload,
  recordId: holdoutRecordIdOf(payload),
  signature,
});

/** The `YYYY-MM` of an ISO time. */
export const monthOf = (timestamp: string): string => timestamp.slice(0, 7);

type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText: Check = (value) => typeof value === "string" && value !== "";
const isCount: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const isTexts: Check = (value) => Array.isArray(value) && value.every(isText);
const isOneOf =
  (...allowed: readonly unknown[]): Check =>
  (value) =>
    allowed.includes(value);

const isSignedCase: Check = (value) =>
  isObject(value) &&
  Object.keys(value).length === 2 &&
  isText(value.id) &&
  isText(value.surfaceHash);

/** What every record carries, as signed. */
const BASE: Readonly<Record<string, Check>> = {
  seq: isCount,
  previousRecordId: (value) => value === null || isText(value),
  registryGenesisHash: isText,
  signer: isText,
  timestamp: isText,
  suite: isText,
  recordId: isText,
  signature: isText,
};

const CUSTODIAN: Readonly<Record<string, Check>> = {
  ...BASE,
  kind: isOneOf("publish", "rotate", "burn"),
  holdoutReference: isText,
  items: (value) => Array.isArray(value) && value.every(isSignedCase),
  retires: isTexts,
  owed: isCount,
};

const OPEN: Readonly<Record<string, Check>> = {
  ...BASE,
  kind: isOneOf("query"),
  phase: isOneOf("open"),
  queryId: isText,
  month: isText,
  holdoutReference: isText,
  holdoutJudgeHash: isText,
};

/** The shape of each kind of record: a burn names the case, a close carries the outcome an open has none of. */
function shapeOf(value: Record<string, unknown>): Readonly<Record<string, Check>> {
  if (value.kind === "burn") return { ...CUSTODIAN, burnedId: isText };
  if (value.kind !== "query") return CUSTODIAN;
  return value.phase === "close"
    ? {
        ...OPEN,
        phase: isOneOf("close"),
        holdoutGap: (gap) => Number.isFinite(gap),
        verdict: isOneOf("pass", "fail"),
      }
    : OPEN;
}

/** Whether a parsed line has exactly the keys of its kind, each of its type: an extra key is a field nothing signed meaningfully. */
function fitsShape(value: object, shape: Readonly<Record<string, Check>>): value is HoldoutRecord {
  return (
    Object.keys(value).every((key) => Object.hasOwn(shape, key)) &&
    Object.entries(shape).every(([key, check]) => check(Reflect.get(value, key)))
  );
}

/** The record a parsed line is, when it has the shape of one. */
export function holdoutRecordOfValue(value: unknown): HoldoutRecord | undefined {
  return isObject(value) && fitsShape(value, shapeOf(value)) ? value : undefined;
}

/** The records of a chain's text, each line parsed: the first line that is no record ends it, reported by its number. */
export function parseHoldoutChain(text: string): {
  readonly records: readonly HoldoutRecord[];
  readonly badLine?: number;
} {
  const records: HoldoutRecord[] = [];
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (const [at, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // not JSON: `value` stays undefined and the line is reported below as no record
    }
    const record = holdoutRecordOfValue(value);
    if (record === undefined) return { records, badLine: at + 1 };
    records.push(record);
  }
  return { records };
}
