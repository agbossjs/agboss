import type { AssembledApplication } from "../../application/assemble.js";
import { requireApplication } from "../../application/application.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import type { ProfileManifest } from "../../manifest/manifest-types.js";
import {
  fallbackOf,
  isModelProviderClass,
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../models/model-provider.decorator.js";
import { providerBaseUrlOf } from "../../models/provider-environment.js";
import { sha256Hex } from "../../trust/canonical.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { suiteEvidenceOf } from "../surface/suite-surfaces.js";
import type { ReplayWorld } from "./world.js";
import { metaOf } from "./world-rag.js";

/**
 * The parts a replay manifest is made of (#863 PR B), one function for each kind of dependency: the runtime, a class's
 * code, a model slot and its endpoints, a knowledge base's data, the suite's mode and cassettes. Each puts its digest into
 * `parts`, or the reason it cannot into `unpinned`: nothing is ever left out.
 */

export type Parts = Record<string, string>;
export type Unpinned = Record<string, string>;

export const digestText = (text: string): string => sha256Hex(text);

/** The part name of a class: its declared name, never a path. */
export const idOf = (cls: Class): string => {
  try {
    return nameOf(cls);
  } catch {
    return cls.name;
  }
};

/** What a class's code part needs of the world: the analyzer's digest and how far it vouches for it. */
export type CodeWorld = Pick<ReplayWorld, "sourceDigestOf" | "closureOf">;

/** A code world that also holds the assembled application: where a node's inherited classes and slots are read. */
export type TargetWorld = CodeWorld & Pick<ReplayWorld, "assembled">;

/** A class's code as a part, or the reason it cannot be one. */
export function codePart(
  world: CodeWorld,
  name: string,
  cls: Class,
  parts: Parts,
  unpinned: Unpinned,
): void {
  const digest = world.sourceDigestOf(cls);
  const closure = world.closureOf(cls);
  if (digest === undefined || closure === "unknown")
    unpinned[name] = `no source digest of ${cls.name}: the project's files do not reach it`;
  else if (closure === "incomplete")
    unpinned[name] = `the closure of ${cls.name} may miss code (a dynamic import)`;
  else parts[name] = digest;
}

/** Everything the runtime adds: the core, the lockfile, the compiler options. */
export function runtimeParts(world: ReplayWorld, parts: Parts, unpinned: Unpinned): void {
  const { coreVersion, lockfileDigest, tsconfigDigest } = world.runtime;
  if (coreVersion === undefined) unpinned.core = "the @agboss/core version is not known";
  else parts.core = digestText(coreVersion);
  if (lockfileDigest === undefined) unpinned.lockfile = "no dependency lockfile";
  else parts.lockfile = lockfileDigest;
  parts.tsconfig = digestText(tsconfigDigest);
}

/** The providers of the application by name. */
export function providersOf(assembled: AssembledApplication): ReadonlyMap<string, Class> {
  const listed = [
    ...assembled.providers.filter(isModelProviderClass),
    ...assembled.workflows.flatMap((workflow) => workflow.modelProviders),
  ];
  return new Map(listed.map((cls) => [modelProviderOf(cls).name, cls]));
}

/** One hop's transport: its resolved base URL (a driver), or the code of its class (a transport provider). */
function hopPart(
  world: ReplayWorld,
  options: KeptModelProviderOptions,
  cls: Class,
): { readonly digest: string } | { readonly why: string } {
  if (options.driver === undefined) {
    const digest = world.sourceDigestOf(cls);
    return digest === undefined || world.closureOf(cls) !== "complete"
      ? { why: `the transport provider ${options.name} has no complete source digest` }
      : { digest };
  }
  try {
    const url = providerBaseUrlOf(options, { env: world.env });
    return url === ""
      ? { why: `the driver of ${options.name} has no base URL` }
      : { digest: digestText(url) };
  } catch {
    return { why: `the base URL of ${options.name} does not resolve (a variable is not set)` };
  }
}

/** The endpoint of a provider and of every provider it falls back to, as parts `endpoint:<slot>:<hop>`. */
export function endpointParts(
  world: ReplayWorld,
  slot: string,
  providerName: string,
  parts: Parts,
  unpinned: Unpinned,
): void {
  const providers = providersOf(world.assembled);
  const seen = new Set<Class>();
  let cls = providers.get(providerName);
  if (cls === undefined) {
    unpinned[`endpoint:${slot}:0`] = `${providerName} is not a @ModelProvider of the application`;
    return;
  }
  for (let hop = 0; cls !== undefined && !seen.has(cls); hop += 1) {
    seen.add(cls);
    const options = modelProviderOf(cls);
    const found = hopPart(world, options, cls);
    const name = `endpoint:${slot}:${String(hop)}`;
    if ("digest" in found) parts[name] = found.digest;
    else unpinned[name] = found.why;
    cls = fallbackOf(options)?.provider;
  }
}

/** A model slot as a part: its identity digest, and the endpoints it is reached at. */
export function slotParts(
  world: ReplayWorld,
  profile: ProfileManifest,
  slots: readonly string[],
  parts: Parts,
  unpinned: Unpinned,
): void {
  for (const key of slots) {
    const model = profile.models[key];
    if (model !== undefined) {
      parts[`model:${key}`] = model.modelIdentityDigest;
      endpointParts(world, key, model.provider, parts, unpinned);
    }
    const prompt = profile.prompts[key];
    if (prompt !== undefined) parts[`prompt:${key}`] = prompt.renderedPromptDigest;
  }
}

export const slotsEndingWith = (profile: ProfileManifest, suffix: string): string[] =>
  [...new Set([...Object.keys(profile.models), ...Object.keys(profile.prompts)])]
    .filter((key) => key.endsWith(suffix))
    .sort();

/** The classes of a node's meta a replay names one by one: what its output may depend on besides the node's own code. */
export function dependenciesOf(meta: Readonly<Record<string, unknown>>): {
  readonly tools: readonly Class[];
  readonly judges: readonly Class[];
  readonly rags: readonly Class[];
  readonly policies: readonly Class[];
  readonly guardrails: readonly Class[];
} {
  const list = (key: string): readonly Class[] => {
    const value = meta[key];
    return Array.isArray(value) ? (value as Class[]) : [];
  };
  return {
    tools: list("tools"),
    judges: list("judges"),
    rags: list("rag"),
    policies: [...list("piiPolicies"), ...list("toolInterceptors")],
    guardrails: list("guardrails"),
  };
}

/** The classes the application and its workflows add for every node: PII policies, guardrails, tool interceptors, memory. */
export function inheritedOf(assembled: AssembledApplication): {
  readonly policies: readonly Class[];
  readonly guardrails: readonly Class[];
} {
  const application = requireApplication(assembled.application, "replay").options;
  const workflows = application.workflows.map((cls) => dependenciesOf(metaOf(cls)));
  return {
    policies: [
      ...assembled.piiPolicies,
      ...(application.toolInterceptors ?? []),
      ...workflows.flatMap((one) => one.policies),
    ],
    guardrails: [...(application.guardrails ?? []), ...workflows.flatMap((one) => one.guardrails)],
  };
}

/** The `ToolEvalMode`, the sandbox services' code and the cassettes the suite's cases read. */
export function suiteParts(
  world: ReplayWorld,
  meta: EvalSuiteMeta,
  parts: Parts,
  unpinned: Unpinned,
): void {
  parts["mode:tool-eval"] = digestText(JSON.stringify({ toolEvalMode: meta.toolEvalMode }));
  (meta.sandbox ?? []).forEach((service, at) => {
    if (typeof service === "function")
      codePart(world, `code:sandbox:${idOf(service)}`, service, parts, unpinned);
    else
      unpinned[`code:sandbox:value-${String(at)}`] =
        "a sandbox service given as a value has no source digest";
  });
  try {
    const evidence = suiteEvidenceOf(meta, world.files);
    if (evidence.toolCassette !== undefined) parts["file:tool-cassette"] = evidence.toolCassette;
    if (evidence.modelCassette !== undefined) parts["file:model-cassette"] = evidence.modelCassette;
  } catch {
    unpinned["file:cassette"] = "a cassette of the suite cannot be read";
  }
}
