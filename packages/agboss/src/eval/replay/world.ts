import type { AssembledApplication } from "../../application/assemble.js";
import { requireApplication } from "../../application/application.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import type { JudgeRecord } from "../../components/judge-decorators.js";
import { profileManifestOf } from "../../manifest/manifest-profile.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { isReplayableNode } from "../../flow/runtime/step-replay.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { SuiteFiles } from "../surface/suite-surfaces.js";
import { replayManifestOf, type ReplayManifest } from "./manifest.js";
import {
  codePart,
  type TargetWorld,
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
  return stepReplayManifestOf(world, meta, { component: target, kind });
}

/**
 * The parts of a node's own dependencies: its code, its tools, judges, guardrails and policies (its own and what the
 * application and its workflows add for every node) and its knowledge bases' identities. Shared by the replay manifest
 * and `targetDigestOf` (decision 145).
 */
export async function dependencyPartsOf(
  world: TargetWorld,
  target: Class,
  parts: Parts,
  unpinned: Unpinned,
): Promise<void> {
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
}

/**
 * The manifest of one node of a workflow a suite runs (decision 142): the same parts as a suite of that one node — its code and
 * the classes its output may depend on, its prompts and models with their endpoints, its knowledge bases' data, the runtime and
 * the application's operational configuration, the suite's tool mode and cassettes.
 */
export async function stepReplayManifestOf(
  world: ReplayWorld,
  meta: EvalSuiteMeta,
  node: { readonly component: Class; readonly kind: ComponentKind.Agent | ComponentKind.Router },
): Promise<ReplayManifest> {
  const { component: target, kind } = node;
  const parts: Parts = {};
  const unpinned: Unpinned = {};
  runtimeParts(world, parts, unpinned);
  const profile = profileManifestOf(world.assembled);
  parts["runtime:config"] = profile.runtimeConfigHash;
  const name = idOf(target);
  await dependencyPartsOf(world, target, parts, unpinned);
  const suffix = `/${kind === ComponentKind.Agent ? "agent" : "router"}:${name}`;
  slotParts(world, profile, slotsEndingWith(profile, suffix), parts, unpinned);
  suiteParts(world, meta, parts, unpinned);
  return replayManifestOf(parts, unpinned);
}

/** A node of a workflow whose step may be replayed: an `@Agent` or a model `@Router`. */
export interface StepNode {
  /** The node's name. */
  readonly id: string;
  readonly component: Class;
  readonly kind: ComponentKind.Agent | ComponentKind.Router;
}

/**
 * The nodes a workflow suite's steps may be replayed for: the agents and the model routers of the workflow its start opens,
 * and of the child workflows it launches, however deep (a child's own steps replay one by one).
 */
export function stepNodesOf(
  assembled: AssembledApplication,
  meta: Pick<EvalSuiteMeta, "start">,
): readonly StepNode[] {
  const { start } = meta;
  if (start === undefined) return [];
  const startName = idOf(start);
  const found = new Map<string, StepNode>();
  const pending = assembled.workflows.filter((workflow) =>
    workflow.graph.starts.includes(startName),
  );
  const seen = new Set<AssembledApplication["workflows"][number]>();
  for (let workflow = pending.pop(); workflow !== undefined; workflow = pending.pop()) {
    if (seen.has(workflow)) continue;
    seen.add(workflow);
    for (const node of workflow.graph.nodes.values()) {
      if (node.kind === ComponentKind.Workflow)
        pending.push(...assembled.workflows.filter((child) => child.graph.type === node.component));
      else if (
        (node.kind === ComponentKind.Agent || node.kind === ComponentKind.Router) &&
        isReplayableNode(node)
      )
        found.set(node.id, { id: node.id, component: node.component, kind: node.kind });
    }
  }
  return [...found.values()];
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
