/**
 * The 5-field POSIX cron (#1615), no dependency: `minute hour day-of-month month day-of-week`, each a list of
 * `*`, `n`, `a-b`, with an optional `/step` on `*` and on a range; month names JAN-DEC and day names SUN-SAT
 * (any case); day-of-week 7 is Sunday. Macros (`@daily`), `L W # ?` and seconds are not cron here.
 */

/** A parsed cron: the allowed values of each field, and whether the two day fields are restricted. */
export interface CronSpec {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0-6, Sunday = 0. */
  readonly daysOfWeek: ReadonlySet<number>;
  /** Vixie: a day field that starts with `*` is unrestricted; when either is, both must match, else either. */
  readonly dayFieldsOr: boolean;
}

/** A cron that did not parse: why, for `[schedule.cron-invalid]`. */
export interface CronProblem {
  readonly problem: string;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldKind {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
  /** What the first name stands for. */
  readonly nameBase?: number;
}

const FIELDS: readonly FieldKind[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { name: "day-of-week", min: 0, max: 7, names: DAYS, nameBase: 0 },
];

function valueOf(text: string, kind: FieldKind): number | undefined {
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return value >= kind.min && value <= kind.max ? value : undefined;
  }
  const at = kind.names?.indexOf(text.toUpperCase()) ?? -1;
  return at === -1 ? undefined : at + (kind.nameBase ?? 0);
}

/** The bounds a range text `*`, `n` or `a-b` names, or why it names none. */
function boundsOf(
  range: string,
  hasStep: boolean,
  kind: FieldKind,
): readonly [number, number] | string {
  if (range === "*") return [kind.min, kind.max];
  const [
    // Stryker disable next-line StringLiteral: split("-") always returns at least one element
    low = "",
    high,
    ...more
  ] = range.split("-");
  if (more.length > 0) return `${kind.name}: "${range}" is not a range`;
  const from = valueOf(low, kind);
  const to = high === undefined ? from : valueOf(high, kind);
  if (from === undefined || to === undefined)
    return `${kind.name}: "${range}" is out of range ${String(kind.min)}-${String(kind.max)}`;
  if (high === undefined && hasStep) return `${kind.name}: "${range}" has a step but no range`;
  if (from > to) return `${kind.name}: the range "${range}" runs backwards`;
  return [from, to];
}

function itemValues(item: string, kind: FieldKind): readonly number[] | string {
  const [
    // Stryker disable next-line StringLiteral: split("/") always returns at least one element
    range = "",
    step,
    ...extra
  ] = item.split("/");
  if (extra.length > 0) return `${kind.name}: "${item}" has two steps`;
  if (step !== undefined && !/^[1-9]\d*$/.test(step))
    return `${kind.name}: the step of "${item}" is not a positive whole number`;
  const bounds = boundsOf(range, step !== undefined, kind);
  if (typeof bounds === "string") return bounds;
  const values: number[] = [];
  for (let value = bounds[0]; value <= bounds[1]; value += Number(step ?? 1)) values.push(value);
  return values;
}

function fieldOf(text: string, kind: FieldKind): ReadonlySet<number> | string {
  const set = new Set<number>();
  for (const item of text.split(",")) {
    const values = itemValues(item, kind);
    if (typeof values === "string") return values;
    for (const value of values) set.add(kind.name === "day-of-week" && value === 7 ? 0 : value);
  }
  return set;
}

/** Parses a 5-field cron; the problem when it is not one. */
export function parseCron(expression: string): CronSpec | CronProblem {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5)
    return { problem: `a cron has 5 fields, "${expression}" has ${String(parts.length)}` };
  const sets: ReadonlySet<number>[] = [];
  for (const [at, kind] of FIELDS.entries()) {
    // Stryker disable next-line StringLiteral: equivalent: parts.length === 5 and FIELDS has indices 0..4, so parts[at] is never undefined
    const set = fieldOf(parts[at] ?? "", kind);
    if (typeof set === "string") return { problem: set };
    sets.push(set);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = sets as [
    ReadonlySet<number>,
    ReadonlySet<number>,
    ReadonlySet<number>,
    ReadonlySet<number>,
    ReadonlySet<number>,
  ];
  const restricted = (at: number): boolean =>
    !(
      parts[at] ??
      // Stryker disable next-line StringLiteral: cron field count is already validated to 5
      ""
    ).startsWith("*");
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayFieldsOr: restricted(2) && restricted(4),
  };
}

/** Whether `parseCron` gave a problem. */
export const isCronProblem = (parsed: CronSpec | CronProblem): parsed is CronProblem =>
  "problem" in parsed;

/** Whether some calendar date in some year can match the month and day fields (`0 0 31 2 *` cannot). */
export function cronCanMatch(spec: CronSpec): boolean {
  const lengths = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const dates = [...spec.months].some((month) =>
    [...spec.daysOfMonth].some((day) => day <= (lengths[month - 1] ?? 0)),
  );
  return spec.dayFieldsOr || dates;
}
