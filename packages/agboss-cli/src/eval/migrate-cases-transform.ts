import { canonicalJson } from "@agboss/core/internal";
import { notDataAt } from "./extract-cases-cli.js";

/**
 * The transform of `agboss eval migrate-cases` (#1031): a function the person wrote, run over each record of a dataset. It
 * decides nothing about approval — the records it returns are data, and the ledger is bound to their content hash, so a
 * record whose surface changed is stale until a person signs it (#1466, #1467). Everything here reports by the NAME of a
 * case and of its top-level fields, never a value of one (decision 117, the seam of #1468: a record a custodian keeps
 * secret is reported the same way).
 */

/** Where a record is: the suite's name, the dataset as the suite wrote it, the record's place in it. */
export interface RecordSite {
  readonly suite: string;
  readonly dataset: string;
  readonly index: number;
}

/** What the script exports (`default` or `transform`): the record in, the record out, or `null` to drop it. */
export type CaseTransform = (record: Record<string, unknown>, site: RecordSite) => unknown;

/** What a record became. */
export enum RecordChange {
  Unchanged = "unchanged",
  /** The same name, another surface or none: the item keeps its id and its content moves. */
  Rewritten = "rewritten",
  /** Another name: the old item is gone (a signed one is orphaned) and the new one is a draft. */
  Renamed = "renamed",
  /** `null`: the record is not in the dataset any more. A signed item is orphaned until a retirement is signed. */
  Dropped = "dropped",
}

/** One record's outcome. */
export interface RecordOutcome {
  readonly index: number;
  readonly name: string;
  readonly change: RecordChange;
  /** The name it has now; for a rename. */
  readonly newName?: string;
  /** The top-level fields that moved, sorted; their values are never reported. */
  readonly fields: readonly string[];
  /** The record as it is after, for the one that is not dropped. */
  readonly record?: Readonly<Record<string, unknown>>;
}

/** Why the migration of a dataset cannot be trusted: a message with no value of any record. */
export interface TransformProblem {
  readonly problem: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A transform a script exports, or why it exports none. */
export function transformOf(module: unknown): CaseTransform | TransformProblem {
  const exported = isRecord(module) ? (module.default ?? module.transform) : undefined;
  return typeof exported === "function"
    ? (exported as CaseTransform)
    : { problem: "the script exports no function: export default (record, site) => record | null" };
}

const nameOf = (record: Record<string, unknown>): string | undefined =>
  typeof record.name === "string" && record.name !== "" ? record.name : undefined;

/** The top-level fields whose content differs between two records, sorted. */
function movedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => canonicalJson(before[key] ?? null) !== canonicalJson(after[key] ?? null))
    .sort();
}

const errorNameOf = (error: unknown): string => (error instanceof Error ? error.name : "a value");

function classOnlyNameOf(error: unknown): string {
  if (!(error instanceof Error)) return "a value";
  const ctor: unknown = Reflect.get(Object.getPrototypeOf(error) as object, "constructor");
  const name = typeof ctor === "function" ? ctor.name : undefined;
  return name !== undefined && name !== "" ? name : "Error";
}

/**
 * How much of a throw the report tells (Decision 134): on a visible dataset the file, the case's name, the error's class and its
 * message (the person debugs their own script on files of the repository); for a custodian's secret holdout (#1468) the
 * class alone — no message, no stack, no name, no index.
 */
export type ErrorDetail = "visible" | "class-only";

const thrownText = (
  error: unknown,
  name: string,
  dataset: string,
  detail: ErrorDetail | undefined,
): string =>
  detail === "class-only"
    ? `the transform threw ${classOnlyNameOf(error)}`
    : `the transform threw ${errorNameOf(error)}${error instanceof Error && error.message !== "" ? `: ${error.message}` : ""} on case "${name}" of ${dataset}`;

const siteText = (site: RecordSite, detail: ErrorDetail | undefined): string =>
  detail === "class-only"
    ? `on ${site.dataset}`
    : `for record ${String(site.index + 1)} of ${site.dataset}`;

/** What the transform returned for one record: the record, `null` for a dropped one, or — as text — why it is neither. */
type Returned = Record<string, unknown> | string | null;

async function returnedBy(
  transform: CaseTransform,
  record: Record<string, unknown>,
  name: string,
  site: RecordSite,
  detail: ErrorDetail | undefined,
): Promise<Returned> {
  const where = siteText(site, detail);
  let returned: unknown;
  try {
    returned = await transform(structuredClone(record), site);
  } catch (error) {
    return thrownText(error, name, site.dataset, detail);
  }
  if (returned === null) return null;
  if (!isRecord(returned)) return `the transform returned no record and not null ${where}`;
  const notData = notDataAt(returned);
  if (notData !== undefined)
    return detail === "class-only"
      ? `the transform returned something that is not data on ${site.dataset}`
      : `the transform returned something that is not data at ${notData} of record ${String(site.index + 1)} of ${site.dataset}`;
  if (nameOf(returned) === undefined)
    return `the transform returned a record with no text name ${where}`;
  return returned;
}

/** The outcome of one record the transform kept, from the record before and after. */
function keptOutcome(
  index: number,
  name: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): RecordOutcome {
  const fields = movedFields(before, after);
  const newName = nameOf(after) ?? name;
  if (fields.length === 0)
    return { index, name, change: RecordChange.Unchanged, fields, record: before };
  return {
    index,
    name,
    change: newName === name ? RecordChange.Rewritten : RecordChange.Renamed,
    ...(newName === name ? {} : { newName }),
    fields,
    record: after,
  };
}

/** The records of a dataset after the transform, one outcome each in order; or the first reason it cannot be trusted. */
export async function migrateRecords(
  records: readonly unknown[],
  transform: CaseTransform,
  at: { readonly suite: string; readonly dataset: string },
  detail?: ErrorDetail,
): Promise<readonly RecordOutcome[] | TransformProblem> {
  const outcomes: RecordOutcome[] = [];
  for (const [index, record] of records.entries()) {
    const site: RecordSite = { ...at, index };
    const name = isRecord(record) ? nameOf(record) : undefined;
    if (!isRecord(record) || name === undefined)
      return {
        problem:
          detail === "class-only"
            ? `a hidden record of ${at.dataset} is not a case with a text name`
            : `record ${String(index + 1)} of ${at.dataset} is not a case with a text name`,
      };
    const returned = await returnedBy(transform, record, name, site, detail);
    if (typeof returned === "string") return { problem: returned };
    outcomes.push(
      returned === null
        ? { index, name, change: RecordChange.Dropped, fields: [] }
        : keptOutcome(index, name, record, returned),
    );
  }
  return outcomes;
}

/** The names the outcomes leave in the dataset, with the ones that are twice. */
export function namesAfter(outcomes: readonly RecordOutcome[]): {
  readonly names: readonly string[];
  readonly twice: readonly string[];
} {
  const names = outcomes.flatMap((one) =>
    one.change === RecordChange.Dropped ? [] : [one.newName ?? one.name],
  );
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const name of names) (seen.has(name) ? twice : seen).add(name);
  return { names, twice: [...twice].sort() };
}
