import { readFileSync } from "node:fs";
import type { Class } from "../../components/injection.js";
import type { JudgeRecord } from "../../components/judge-decorators.js";
import { componentOf } from "../../components/metadata.js";
import type { Surface } from "../../trust/surface.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { caseSurfaceOf } from "./case-surface.js";
import type { SurfaceContext } from "./context.js";
import { judgeEvidenceOf } from "./judge-evidence.js";
import { judgeSurfaceOf } from "./judge-surface.js";
import { suitePolicySurfaceOf } from "./suite-surface.js";

/**
 * Every protected surface of one suite (#1466): its policy, each of its cases and each judge it or its
 * cases name. A judge shared by two suites is one surface, in both lists — the caller keeps one by `itemId`.
 */
export function surfacesOfSuite(
  meta: EvalSuiteMeta,
  context: SurfaceContext = {},
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): readonly Surface[] {
  const judges = new Set<Class>([...meta.judges, ...meta.cases.flatMap((one) => one.judges ?? [])]);
  return [
    suitePolicySurfaceOf(meta, context),
    ...meta.cases.map((one) => caseSurfaceOf(meta, one, context)),
    ...[...judges].map((cls) => {
      const record = componentOf(cls)?.meta as JudgeRecord | undefined;
      if (record === undefined) throw new TypeError(`${cls.name}: not a @Judge class`);
      const sourceDigest = context.sourceDigestOf?.(cls);
      return judgeSurfaceOf(
        record,
        {
          ...judgeEvidenceOf(record, read),
          ...(sourceDigest === undefined ? {} : { sourceDigest }),
        },
        context,
      );
    }),
  ];
}
