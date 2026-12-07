import { GUARANTEE_TITLES, ruleStatementOf, type RuleStatement } from "@agboss/core/internal";

/**
 * What `agboss explain <rule>` says of the property a rule protects (#1455): the guarantee it serves
 * (`Wiki → Guarantees`), whether it is an error or a warning, and the release it appeared in. The words
 * come from the one table of `rule-statements.ts`, so the page, the test and this output never differ.
 */

/** The same explanation with the table's statement, when the code is a rule it lists. */
export function withStatement<
  TExplanation extends { readonly code: string; readonly statement?: RuleStatement },
>(explanation: TExplanation): TExplanation {
  const statement = ruleStatementOf(explanation.code);
  return statement === undefined ? explanation : { ...explanation, statement };
}

const SERVES_TEXT: Readonly<Record<string, string>> = {
  assumption:
    "the assumption under S2 and S3: components keep no state, so a value reaches a node only through the graph",
  shape: "a rule of shape: a declaration that is well formed; no guarantee rests on it alone",
  naming: "a rule of naming; no guarantee rests on it",
  advice: "advice from the source; no guarantee rests on it",
  "other-layer": "a code another layer or step reports; the layer says what it protects",
};

const servesText = ({ serves }: RuleStatement): string =>
  serves in GUARANTEE_TITLES
    ? `${serves} — ${GUARANTEE_TITLES[serves as keyof typeof GUARANTEE_TITLES]} (Wiki → Guarantees)`
    : (SERVES_TEXT[serves] ?? serves);

/** The lines of a statement: what the rule serves, its grade and its release. */
export function statementLines(statement: RuleStatement | undefined): readonly string[] {
  if (statement === undefined) return [];
  const { severity, since, promotedIn } = statement;
  return [
    "",
    `Serves: ${servesText(statement)}.`,
    ...(severity === undefined
      ? []
      : [
          `Grade: ${severity}${promotedIn === undefined ? "" : ` (a warning before ${promotedIn}: a guarantee rests on it)`}.`,
        ]),
    `Since: ${since}.`,
  ];
}
