import type { FoundEvalSuite, JudgeGateTrigger } from "@agboss/core/internal";
import type { CliApplication } from "../cli/cli-application.js";
import type { CommandContext } from "../cli/context.js";
import { affectedOptionOf, selectionOf, type SuiteSelection } from "./affected-cli.js";
import { reasonsLineOf } from "./affected.js";
import { triggerOf } from "./judge-gate-cli.js";
import { tierOf } from "./run-options.js";

/** A suite `--affected` did not run: nothing it depends on changed since its baseline. */
export interface SkippedSuite {
  readonly suite: string;
  readonly reason: "unaffected";
  /** The baseline it was proven unchanged against. */
  readonly baseline: { readonly file: string; readonly ref?: string };
}

/** The suites to run, and — under `--affected` — the ones proven unchanged and left out (said on the way). */
export async function affectedOf(
  context: CommandContext,
  loaded: CliApplication,
  every: readonly FoundEvalSuite[],
  trigger: JudgeGateTrigger = triggerOf(context),
): Promise<{
  readonly suites: readonly FoundEvalSuite[];
  readonly skipped?: readonly SkippedSuite[];
}> {
  const ref = affectedOptionOf(context);
  if (ref === undefined) return { suites: every };
  // the run's own trigger (`--trigger local`, else the environment's): a protected, release or schedule run is whole
  const decided: readonly SuiteSelection[] = await selectionOf(context, loaded, every, {
    tier: tierOf(context),
    ref,
    trigger,
  });
  const byName = new Map(decided.map((one) => [one.suite, one]));
  const isRun = (found: FoundEvalSuite): boolean => byName.get(found.name)?.isAffected !== false;
  for (const found of every) {
    const one = byName.get(found.name);
    context.say(
      isRun(found)
        ? `affected: ${found.name} — ${reasonsLineOf(one?.reasons ?? [])}`
        : `unchanged: ${found.name} — its baseline holds, not run`,
    );
  }
  const skipped = decided
    .filter((one) => !one.isAffected)
    .map((one) => ({
      suite: one.suite,
      reason: "unaffected" as const,
      baseline: {
        file: one.baseline.file,
        ...(one.baseline.ref === undefined ? {} : { ref: one.baseline.ref }),
      },
    }));
  return { suites: every.filter(isRun), skipped };
}
