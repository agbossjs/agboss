import { evalSuiteOf, loadEvalSuites, type ShadowJudge } from "@agboss/core/internal";
import { nameOf, type Class } from "@agboss/core";

/**
 * The judges `agboss eval shadow-replay --judges` (#726) runs on both sides of a replay: each eval suite of a workflow
 * gives its judges to its start, the suite's `modelProvider` pinning their models; a judge two suites of one start list
 * runs once, with the first suite's provider. A suite of one node judges no start: it gives none.
 */
export async function shadowJudgesOf(
  application: Class,
  options: { readonly typescript?: boolean },
): Promise<ReadonlyMap<string, readonly ShadowJudge[]>> {
  const byStart = new Map<string, ShadowJudge[]>();
  for (const found of await loadEvalSuites(application, options)) {
    const meta = evalSuiteOf(found.suite);
    if (meta?.start === undefined) continue;
    const start = nameOf(meta.start);
    const judges = byStart.get(start) ?? [];
    for (const judge of meta.judges)
      if (!judges.some((one) => one.judge === judge))
        judges.push({
          judge,
          ...(meta.modelProvider === undefined ? {} : { suiteProvider: meta.modelProvider }),
        });
    byStart.set(start, judges);
  }
  return byStart;
}
