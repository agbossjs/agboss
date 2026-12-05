import { checkEvalSuite, loadEvalSuites } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";

/** What a suite pins of its holdout (#1468), and its own limits: none of a field when the suite says nothing of it. */
export interface SuitePin {
  readonly name: string;
  readonly holdoutReference: string | undefined;
  readonly holdoutBudget: number | undefined;
  readonly holdoutMaxGap: number | undefined;
}

/** A suite that pins a hidden set. */
export type PinnedSuite = SuitePin & { readonly holdoutReference: string };

/** The suites of the application — only `only` when it names one — as they pin a holdout. */
export async function suitePinsOf(
  context: CommandContext,
  only: string | undefined,
): Promise<readonly SuitePin[]> {
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  const chosen = found.filter((one) => only === undefined || one.name === only);
  if (only !== undefined && chosen.length === 0)
    throw usageError("holdout", "usage.option-value", `no eval suite named "${only}"`);
  return chosen.map((one) => {
    const meta = checkEvalSuite(loaded.application, one.suite);
    return {
      name: one.name,
      holdoutReference: meta.holdoutReference,
      holdoutBudget: meta.holdoutBudget,
      holdoutMaxGap: meta.holdoutMaxGap,
    };
  });
}

/** The suites that pin a hidden set. */
export const pinnedOf = (pins: readonly SuitePin[]): readonly PinnedSuite[] =>
  pins.flatMap((pin) =>
    pin.holdoutReference === undefined ? [] : [{ ...pin, holdoutReference: pin.holdoutReference }],
  );
