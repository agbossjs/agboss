import type { AssembledApplication } from "../../application/assemble.js";
import { requireApplication } from "../../application/application.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import type { JudgeRecord } from "../../components/judge-decorators.js";
import { profileManifestOf } from "../../manifest/manifest-profile.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { SuiteFiles } from "../surface/suite-surfaces.js";
import { replayManifestOf, type ReplayManifest } from "./manifest.js";
import {
  codePart,
  dependenciesOf,
  digestText,
  endpointParts,
  idOf,
  inheritedOf,
  runtimeParts,
  slotParts,
  slotsEndingWith,
  suiteParts,
  type Parts,
  type Unpinned,
} from "./world-parts.js";
import { metaOf, ragIdentityOf } from "./world-rag.js";

/**
 * The dependency manifests of a suite's node and of a model judge (#863 PR B, decisions 34, 40, 54, 63, 77), built on
 * what already exists and never on a hashing of its own: the node's `sourceDigest` with the closure of its code (#1466),
 * the rendered prompt and the model identity each slot resolves to (`profileManifestOf`, #1461), the judge's surface
 * (#1466), and the cache-only runtime fields — `@agboss/core`'s version, the lockfile's digest, the `tsconfig` options'
 * digest and the transport endpoint of the model and of every hop of its fallback chain, as the process's environment
 * resolves it. The CLI reads the sources and the files and hands them in: the core reads no project.
 *
 * Every part a replay cannot vouch for is `unpinned`, never left out: a class whose closure may miss code, a knowledge
 * base with neither `version` nor `fingerprint()`, a provider that is not one of the application's, an endpoint that
 * does not resolve. The names are the same on every OS; a file's digest is of its text with the line ends read as one.
 */

/** What the caller read of the project. */
export interface ReplayWorld {
  readonly assembled: AssembledApplication;
  /** The process's environment: where the references of a driver (its base URL) are read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The digest of a class's source with its closure; `undefined` for one the project's files do not reach. */
  readonly sourceDigestOf: (cls: Class) => string | undefined;
  /** How far the digest vouches for the class: `incomplete` (a dynamic import may hide code) and `unknown` are unpinned. */
  readonly closureOf: (cls: Class) => "complete" | "incomplete" | "unknown";
  readonly runtime: {
    readonly coreVersion?: string | undefined;
    readonly lockfileDigest?: string | undefined;
    /** The digest of the runtime-affecting compiler options; `""` for a project with none. */
    readonly tsconfigDigest: string;
  };
  /** The folder of the suite's file and how its cassettes are read. */
  readonly files: SuiteFiles;
  /** The surface hash of a judge (`judge:<name>`, #1466); `undefined`: the judge has none, it is unpinned. */
  readonly judgeSurfaceOf: (name: string) => string | undefined;
}

/**
 * The manifest of a suite of one node: the node's code and the classes its output may depend on, its prompts and models
 * with their endpoints, its knowledge bases' data, the tools' mode, the cassettes, the runtime and the application's
 * operational configuration.
 */
export async function nodeReplayManifestOf(
  world: ReplayWorld,
  meta: EvalSuiteMeta,
): Promise<ReplayManifest | undefined> {
  const { target } = meta;
  const kind = nodeKindOf(meta);
  if (target === undefined || kind === undefined) return undefined;
  const parts: Parts = {};
  const unpinned: Unpinned = {};
  runtimeParts(world, parts, unpinned);
  const profile = profileManifestOf(world.assembled);
  parts["runtime:config"] = profile.runtimeConfigHash;
  const name = idOf(target);
  codePart(world, `code:${name}`, target, parts, unpinned);
  const inherited = inheritedOf(world.assembled);
  const found = dependenciesOf(metaOf(target));
  for (const tool of found.tools) codePart(world, `tool:${idOf(tool)}`, tool, parts, unpinned);
  for (const judge of found.judges) codePart(world, `judge:${idOf(judge)}`, judge, parts, unpinned);
  for (const one of [...found.guardrails, ...inherited.guardrails])
    codePart(world, `guardrail:${idOf(one)}`, one, parts, unpinned);
  for (const one of [...found.policies, ...inherited.policies])
    codePart(world, `policy:${idOf(one)}`, one, parts, unpinned);
  for (const rag of found.rags) {
    const id = `rag:${idOf(rag)}`;
    const identity = await ragIdentityOf(rag);
    if (identity === undefined)
      unpinned[id] = `${rag.name} has neither @Rag({ version }) nor fingerprint()`;
    else parts[id] = digestText(identity);
  }
  const suffix = `/${kind === ComponentKind.Agent ? "agent" : "router"}:${name}`;
  slotParts(world, profile, slotsEndingWith(profile, suffix), parts, unpinned);
  suiteParts(world, meta, parts, unpinned);
  return replayManifestOf(parts, unpinned);
}

/**
 * The manifest of a model judge: its surface (prompt identity, model identity, fixtures, tolerances, code — #1466), the
 * runtime, and the endpoint of its model and of every hop of the chain it falls back to. A judge with no surface is unpinned.
 */
export function judgeReplayManifestOf(
  world: ReplayWorld,
  judge: Class,
  suite: Pick<EvalSuiteMeta, "modelProvider">,
): ReplayManifest {
  const record = componentOf(judge)?.meta as JudgeRecord | undefined;
  const name = record?.name ?? idOf(judge);
  const parts: Parts = {};
  const unpinned: Unpinned = {};
  runtimeParts(world, parts, unpinned);
  const surface = world.judgeSurfaceOf(name);
  if (surface === undefined) unpinned[`judge:${name}`] = "the judge has no surface";
  else parts[`judge:${name}`] = surface;
  const profile = profileManifestOf(world.assembled);
  const slots = slotsEndingWith(profile, `/judge:${name}`);
  const pinned =
    record?.modelProvider ??
    suite.modelProvider ??
    requireApplication(world.assembled.application, "replay").options.modelProvider;
  if (pinned !== undefined)
    endpointParts(world, `judge:${name}`, modelProviderOf(pinned).name, parts, unpinned);
  else slotParts(world, profile, slots, parts, unpinned);
  return replayManifestOf(parts, unpinned);
}
