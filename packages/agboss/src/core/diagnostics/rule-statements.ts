import { SERVES_TEXT } from "./rule-serves.js";
import { SINCE_TEXT } from "./rule-since.js";

/**
 * What each rule code of the language serves (#1455): the guarantee of `wiki/Guarantees.md` a rule
 * establishes (S1-S9), the assumption it keeps (components keep no state), or — said plainly — that it
 * is a rule of naming or of shape (a declaration that is well formed), advice that no guarantee rests
 * on, or a code another layer reports (`agboss explain` names that layer, #1464). Read by
 * `agboss explain`, so the words a developer sees come from one table; a test fails for a code of the
 * catalog or of `RuleCode` that is missing from it, and for a warning that a guarantee names.
 *
 * The version a code "appeared in" is the first release whose source holds it; a code that became an
 * error later (a guarantee cannot rest on a warning) says so in `PROMOTED`.
 */

/** The guarantees the static check states (Wiki → Guarantees). */
export type StaticGuarantee = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8" | "S9";

/** What a rule serves: a guarantee, or what it says instead of one. */
export type RuleClass =
  | StaticGuarantee
  /** Keeps an assumption the guarantees rest on: components keep no state (`[state.*]`). */
  | "assumption"
  /** A rule of the form of a declaration: an option's value, a listed class's kind. */
  | "shape"
  /** A rule of names: kebab-case, a kind suffix, a name used twice. */
  | "naming"
  /** Advice from the source: a warning, and no guarantee rests on it. */
  | "advice"
  /** Reported by another layer (compatibility, the project gate) or by a CLI step, not a rule of the language. */
  | "other-layer";

/** What `agboss explain` says of a rule code beyond its meaning. */
export interface RuleStatement {
  readonly serves: RuleClass;
  /** Absent for a code another layer reports: its layer decides. */
  readonly severity?: "error" | "warning";
  /** The first release whose source holds the code. */
  readonly since: "0.1.0" | "0.1.1" | "0.1.2" | "0.1.3" | "0.1.4";
  /** A warning that became an error in this release, because a guarantee rests on it. */
  readonly promotedIn?: "0.1.2";
}

/** The title of each guarantee, as the page states it. */
export const GUARANTEE_TITLES: Readonly<Record<StaticGuarantee, string>> = {
  S1: "A flow is well formed",
  S2: "Inputs are there",
  S3: "Inputs are current",
  S4: "Branches are exhaustive",
  S5: "Executions are bounded",
  S6: "Undo is complete",
  S7: "A limit's handler cannot spend",
  S8: "Everything is wired",
  S9: "Effects are accounted for",
};

/** `class: codes…` blocks as the data files write them: the codes of each key. */
function blocksOf(text: string): ReadonlyMap<string, readonly string[]> {
  const blocks = new Map<string, string[]>();
  let key = "";
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    if (line.endsWith(":")) {
      key = line.slice(0, -1);
      blocks.set(key, []);
    } else blocks.get(key)?.push(...line.trim().split(/\s+/u));
  }
  return blocks;
}

const SERVES = blocksOf(SERVES_TEXT);
const SINCE = blocksOf(SINCE_TEXT);

/** Warnings of 0.1.1 that are errors since 0.1.2: a guarantee rests on each (#1455, decision 32). */
const PROMOTED: ReadonlySet<string> = new Set(SINCE.get("promoted"));

/** The warnings that no guarantee names and that are not in the "advice" class. */
const OTHER_WARNINGS: ReadonlySet<string> = new Set(["federation.version-not-bumped"]);

/** The releases with a block of their own, oldest first; a code in none is new in 0.1.2. */
const RELEASES = ["0.1.0", "0.1.1", "0.1.3", "0.1.4"] as const;

const sinceOf = (code: string): RuleStatement["since"] =>
  RELEASES.find((release) => SINCE.get(release)?.includes(code) === true) ?? "0.1.2";

/** The grade of a rule: a warning is advice (or `federation.version-not-bumped`); another layer's code has none here. */
function severityOf(serves: string, code: string): RuleStatement["severity"] {
  if (serves === "advice" || OTHER_WARNINGS.has(code)) return "warning";
  return serves === "other-layer" ? undefined : "error";
}

function build(): ReadonlyMap<string, RuleStatement> {
  const statements = new Map<string, RuleStatement>();
  for (const [serves, codes] of SERVES)
    for (const code of codes) {
      const severity = severityOf(serves, code);
      statements.set(code, {
        serves: serves as RuleClass,
        ...(severity === undefined ? {} : { severity }),
        since: sinceOf(code),
        ...(PROMOTED.has(code) ? { promotedIn: "0.1.2" as const } : {}),
      });
    }
  return statements;
}

const STATEMENTS = build();

/** What the table says of a code; `undefined` for a code it does not list. */
export const ruleStatementOf = (code: string): RuleStatement | undefined => STATEMENTS.get(code);

/** Every code the table lists. */
export const statedRuleCodes = (): readonly string[] => [...STATEMENTS.keys()];

/** The rule codes that serve a guarantee, assumption or other class, sorted. */
export const rulesServing = (serves: RuleClass): readonly string[] =>
  [...(SERVES.get(serves) ?? [])].sort();
