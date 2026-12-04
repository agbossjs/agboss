import { unmatchedMessageOf, unmatchedSurfaces, type Surface } from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import type { CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import type { CompactBaselineSection } from "./baseline-compact.js";
import { trustGateOf } from "./baseline-gate.js";
import { collectSurfaces } from "./surfaces-cli.js";

/**
 * What a run says of the baseline it was compared with, without failing for it (#864, #1466, #1467): the
 * surfaces the baseline's section was measured against that are not the surfaces now — a case, the suite's
 * policy or a judge changed since (`unmatchedSurfaces`) — and the approvals the ledger holds against those
 * now (stale, orphaned, forked). A local run only tells: `--save-baseline` blocks on the same findings, and
 * the project's gate reports them (#1464).
 */

/** The surfaces a section is measured against that this run covers: the suite's policy, its judges, its own cases. */
function surfacesInScope(
  surfaces: ReadonlyMap<string, Surface>,
  suite: string,
  ran: ReadonlySet<string>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    [...surfaces.values()]
      .filter(
        (one) =>
          !one.itemId.startsWith("case:") ||
          (one.itemId.startsWith(`case:${suite}/`) && ran.has(one.itemId)),
      )
      .map((one) => [one.itemId, one.hash]),
  );
}

/** The advisories of a run compared with a compact baseline: none when nothing is amiss, or when the surfaces cannot be read. */
export async function advisoriesOf(
  context: CommandContext,
  run: { readonly report: EvalRunReport; readonly section: CompactBaselineSection },
): Promise<readonly string[]> {
  const { report, section } = run;
  try {
    const { surfaces, root } = await collectSurfaces(context, { suite: report.suite });
    const ran = new Set(report.cases.map((one) => `case:${report.suite}/${one.name}`));
    const findings = unmatchedSurfaces(
      section.surfaces,
      surfacesInScope(surfaces, report.suite, ran),
    );
    const gate = trustGateOf(context, root, {
      name: report.suite,
      surfaces,
      ran: report.cases.map((one) => one.name),
      hasBaseline: true,
    });
    return [
      ...(findings.length === 0 ? [] : [unmatchedMessageOf("the baseline", findings)]),
      ...gate.blocking.map(
        (message) => `${message} — a baseline cannot be saved until it is signed`,
      ),
    ];
  } catch (error) {
    // a surface that cannot be hashed fails the commands that need it (`eval surfaces`, `--save-baseline`), not a run
    if (error instanceof CliError && error.code === "eval.surface-uncanonical")
      return [`the baseline's surfaces were not checked: ${error.message}`];
    throw error;
  }
}
