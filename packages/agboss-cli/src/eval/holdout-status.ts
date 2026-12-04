import {
  budgetOf,
  parseHoldoutReference,
  signedBundleOf,
  queriesLeftOf,
  queriesUsedOf,
  utcMonthOf,
  type HoldoutState,
  type SuiteState,
} from "@agboss/core/internal";

/**
 * What `agboss holdout status` and `verify` say of the signed state and the suites' pinned references (#1468): per suite, the
 * pinned reference and whether the custodian's chain has it in force, the age of the set, the cases burned, the replacements
 * owed and the queries left this UTC month. Never a case name, a case's content or a result of one: only counts.
 */

/** What a suite pins of its holdout, and its own limits. */
export interface SuitePin {
  readonly name: string;
  readonly holdoutReference?: string;
  readonly holdoutBudget?: number;
}

/** One suite's holdout, in figures. */
export interface SuiteStatus {
  readonly suite: string;
  /** The reference the suite pins in git; none when it pins none. */
  readonly holdoutReference: string | null;
  /** Whether the pinned reference is a set in force; none without a pin. */
  readonly pinnedInForce: boolean | null;
  /** The reference of the newest set the custodian signed; none when the chain has none for the suite. */
  readonly latestReference: string | null;
  readonly cases: number | null;
  /** Whole days since the newest set was signed. */
  readonly setAgeDays: number | null;
  readonly burned: number;
  readonly owed: number;
  readonly month: string;
  readonly budget: number;
  readonly used: number;
  readonly left: number;
}

const DAY_MS = 86_400_000;

/** What the chain holds of a suite's set; nothing when it holds none. */
function setFiguresOf(held: SuiteState | undefined, now: Date) {
  if (held === undefined)
    return { latestReference: null, cases: null, setAgeDays: null, burned: 0, owed: 0 };
  return {
    latestReference: held.latestReference,
    cases: held.sets.get(held.latestReference)?.length ?? null,
    setAgeDays: Math.max(0, Math.floor((now.getTime() - Date.parse(held.changedAt)) / DAY_MS)),
    burned: held.burned.length,
    owed: held.owed,
  };
}

/** What the suite pins and whether the chain has it in force. */
function pinFiguresOf(held: SuiteState | undefined, pinned: string | undefined) {
  return {
    holdoutReference: pinned ?? null,
    pinnedInForce: pinned === undefined ? null : (held?.sets.has(pinned) ?? false),
  };
}

/** The month's budget of a suite and how much of it is spent. */
function budgetFiguresOf(
  held: SuiteState | undefined,
  own: number | undefined,
  project: number | undefined,
  now: Date,
) {
  const month = utcMonthOf(now);
  const budget = budgetOf(own, project);
  const used = queriesUsedOf(held, month);
  return { month, budget, used, left: queriesLeftOf(budget, used) };
}

/** The status of one suite: what it pins (if it does) and what the chain holds of it (if it does). */
function statusOfSuite(
  suite: string,
  held: SuiteState | undefined,
  pin: SuitePin | undefined,
  figures: { readonly projectBudget: number | undefined; readonly now: Date },
): SuiteStatus {
  return {
    suite,
    ...pinFiguresOf(held, pin?.holdoutReference),
    ...setFiguresOf(held, figures.now),
    ...budgetFiguresOf(held, pin?.holdoutBudget, figures.projectBudget, figures.now),
  };
}

/** The status of every suite that pins a reference or has records in the chain, by name. */
export function statusOf(
  state: HoldoutState,
  pins: readonly SuitePin[],
  projectBudget: number | undefined,
  now: Date,
): readonly SuiteStatus[] {
  const names = new Set([
    ...pins.filter((one) => one.holdoutReference !== undefined).map((one) => one.name),
    ...state.suites.keys(),
  ]);
  return [...names].sort().map((suite) =>
    statusOfSuite(
      suite,
      state.suites.get(suite),
      pins.find((one) => one.name === suite),
      { projectBudget, now },
    ),
  );
}

/** What does not verify of the pins, as words with no value in them: a pin that is no reference, or names no set in force. */
export function pinProblemsOf(state: HoldoutState, pins: readonly SuitePin[]): readonly string[] {
  return pins.flatMap((pin) => {
    if (pin.holdoutReference === undefined) return [];
    if (parseHoldoutReference(pin.holdoutReference) === undefined)
      return [`${pin.name}: holdoutReference is not a digest-pinned reference`];
    return state.suites.get(pin.name)?.sets.has(pin.holdoutReference) === true
      ? []
      : [
          `${pin.name}: the pinned holdoutReference is not a set the custodian signed and left in force`,
        ];
  });
}

/** The lines `status` prints for one suite. */
export function statusLinesOf(status: SuiteStatus): readonly string[] {
  const pinned =
    status.holdoutReference === null
      ? "no holdoutReference pinned"
      : `${status.holdoutReference} (${status.pinnedInForce === true ? "in force" : "NOT in force"})`;
  return [
    `${status.suite}: ${pinned}`,
    `  newest set: ${status.latestReference ?? "none"}${status.cases === null ? "" : `, ${String(status.cases)} cases, signed ${String(status.setAgeDays)} days ago`}`,
    `  burned: ${String(status.burned)}, replacements owed: ${String(status.owed)}`,
    `  queries in ${status.month}: ${String(status.used)} of ${String(status.budget)} used, ${String(status.left)} left`,
  ];
}

/**
 * What does not verify of each pinned set as the store keeps it: its text is not the text of its digest, or not the cases the
 * custodian signed (a swapped, edited, added or missing case). Words with no value in them; `readBundle` may throw, which is a set not read.
 */
export async function storedProblemsOf(
  state: HoldoutState,
  pins: readonly SuitePin[],
  readBundle: (digest: string) => Promise<string | undefined>,
): Promise<readonly string[]> {
  const problems: string[] = [];
  for (const pin of pins) {
    const reference =
      pin.holdoutReference === undefined ? undefined : parseHoldoutReference(pin.holdoutReference);
    const signed =
      pin.holdoutReference === undefined
        ? undefined
        : state.suites.get(pin.name)?.sets.get(pin.holdoutReference);
    // a pin that is no reference, or no set in force, is `pinProblemsOf`'s
    if (reference === undefined || signed === undefined) continue;
    let text: string | undefined;
    try {
      text = await readBundle(reference.digest);
    } catch {
      text = undefined;
    }
    if (signedBundleOf(text, reference.digest, signed) === undefined)
      problems.push(`${pin.name}: the stored set is not the one the custodian signed`);
  }
  return problems;
}
