import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Class } from "../../components/injection.js";
import type { JudgeRecord } from "../../components/judge-decorators.js";
import { componentOf } from "../../components/metadata.js";
import { canonicalDigest, SurfaceError, sha256Hex } from "../../trust/canonical.js";
import { modelIdentityDigest } from "../../trust/digests.js";
import type { Surface } from "../../trust/surface.js";
import { hopIdentitiesOf } from "../../models/fallback-chain.js";
import {
  DEFAULT_MODEL_ALIAS,
  modelNamedBy,
  providerOptionsOf,
} from "../../models/model-cascade.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { JUDGE_GATE_TOLERANCES } from "../judge-gate/gate.js";
import { caseSurfaceOf, type CaseEvidence } from "./case-surface.js";
import { classIdOf, type SurfaceContext } from "./context.js";
import { judgeEvidenceOf } from "./judge-evidence.js";
import { judgeSurfaceOf } from "./judge-surface.js";
import { suitePolicySurfaceOf } from "./suite-surface.js";

/** Where a suite's files are, and how they are read. */
export interface SuiteFiles {
  /** The folder of the suite's file: its cassettes and `judges/<judge>.fixtures.jsonl` are read from here. */
  readonly dir?: string;
  readonly read?: (path: string) => string;
}

const readOf = (files: SuiteFiles): ((path: string) => string) =>
  files.read ?? ((path) => readFileSync(path, "utf8"));

/** The digest of a file a suite names; a file that cannot be read fails closed, never leaves the surface. */
function fileDigest(files: SuiteFiles, path: string, what: string): string {
  try {
    return sha256Hex(readOf(files)(path));
  } catch {
    throw new SurfaceError({
      path: what,
      reason: "a file the suite reads is missing or unreadable",
    });
  }
}

/** The model cassette's digest; `absent` for one not recorded yet, so recording it changes the surface. */
function modelCassetteOf(meta: EvalSuiteMeta, files: SuiteFiles, dir: string): string | undefined {
  const cassette = meta.modelCassette;
  if (cassette === undefined) return undefined;
  const name = `${cassette.name ?? meta.name}.cassette.json`;
  const path = resolve(dir, cassette.dir ?? "__cassettes__", name);
  const present = files.read !== undefined || existsSync(path);
  return present ? fileDigest(files, path, `suite:${meta.name}`) : "absent";
}

/** The content digests of the files every case of a suite reads: its tool cassette and its model cassette. */
export function suiteEvidenceOf(meta: EvalSuiteMeta, files: SuiteFiles): CaseEvidence {
  const dir = files.dir;
  if (dir === undefined) {
    if (meta.toolCassette !== undefined || meta.modelCassette !== undefined)
      throw new SurfaceError({
        path: `suite:${meta.name}`,
        reason: "its cassettes cannot be found: no folder was given",
      });
    return {};
  }
  const tool =
    meta.toolCassette === undefined
      ? {}
      : { toolCassette: fileDigest(files, join(dir, meta.toolCassette), `suite:${meta.name}`) };
  return { ...tool, modelCassette: modelCassetteOf(meta, files, dir) };
}

const linesOfFixtures = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);

/**
 * The `fixtures` part a judge's surface holds for a fixtures file of this text (#871): what a
 * signature over the judge covers of its fixtures. The gate checks the file it runs against it.
 */
export const judgeFixturesPartOf = (text: string): string =>
  canonicalDigest(canonicalDigest(linesOfFixtures(text)));

/** A judge's fixtures as `judges/<judge>.fixtures.jsonl` keeps them; none when there is no file. */
function fixturesOf(files: SuiteFiles, name: string): unknown {
  if (files.dir === undefined) return undefined;
  const path = join(files.dir, "judges", `${name}.fixtures.jsonl`);
  if (files.read === undefined && !existsSync(path)) return undefined;
  return linesOfFixtures(readOf(files)(path));
}

/** The model identity as the judge declares it, where the context resolves none (`judgeWorldOf`). */
function declaredModelIdentity(record: JudgeRecord): string {
  const { model = DEFAULT_MODEL_ALIAS, modelProvider: cls } = record;
  const options = cls === undefined ? undefined : providerOptionsOf(cls);
  const fallbackChain =
    cls === undefined || options === undefined
      ? []
      : hopIdentitiesOf(cls, modelNamedBy(options, model) ?? model);
  return modelIdentityDigest({
    provider: cls === undefined ? "default" : classIdOf(cls),
    model,
    fallbackChain,
  });
}

/**
 * Every protected surface of one suite (#1466): its policy, each of its cases and each judge it or its
 * cases name. A judge shared by two suites is one surface, in both lists — the caller keeps one by `itemId`.
 * The files the suite reads (cassettes, judge fixtures) are digested by content.
 */
export function surfacesOfSuite(
  meta: EvalSuiteMeta,
  context: SurfaceContext = {},
  files: SuiteFiles = {},
): readonly Surface[] {
  const evidence = suiteEvidenceOf(meta, files);
  const judges = new Set<Class>([...meta.judges, ...meta.cases.flatMap((one) => one.judges ?? [])]);
  return [
    suitePolicySurfaceOf(meta, context),
    ...meta.cases.map((one) => caseSurfaceOf(meta, one, context, evidence)),
    ...[...judges].map((cls) => {
      const record = componentOf(cls)?.meta as JudgeRecord | undefined;
      if (record === undefined) throw new TypeError(`${cls.name}: not a @Judge class`);
      const sourceDigest = context.sourceDigestOf?.(cls);
      const fixtures = fixturesOf(files, record.name);
      const world = context.judgeWorldOf?.(cls);
      return judgeSurfaceOf(
        record,
        {
          ...judgeEvidenceOf(record, readOf(files), world?.renderedPrompt),
          modelIdentityDigest: world?.modelIdentityDigest ?? declaredModelIdentity(record),
          tolerances: JUDGE_GATE_TOLERANCES,
          ...(fixtures === undefined ? {} : { fixtures: canonicalDigest(fixtures) }),
          sourceDigest,
        },
        context,
      );
    }),
  ];
}
