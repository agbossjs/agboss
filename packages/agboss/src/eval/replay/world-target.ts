import type { Class } from "../../components/injection.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { profileManifestOf } from "../../manifest/manifest-profile.js";
import { fallbackOf, modelProviderOf } from "../../models/model-provider.decorator.js";
import { canonicalDigest } from "../../trust/canonical.js";
import { nodeOf } from "../suite/node-suite-rules.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import {
  codePart,
  idOf,
  providersOf,
  type Parts,
  type TargetWorld,
  type Unpinned,
} from "./world-parts.js";
import { dependencyPartsOf } from "./world.js";

/**
 * What a suite of one node rests on, as one portable digest (#863, decision 145): the node's code and the code of its
 * bound tools, judges, guardrails and policies (its own and the application's), the identity of its knowledge bases,
 * the identity of the prompt and the model its slots resolve to, the code of a transport provider that is a class, and
 * the digest of the application's operational configuration. `eval run --affected` compares it with the one a baseline
 * recorded, in `BaselineRuntime.targetDigest`; the suite's policy surface, which a person signs, does not hold it
 * (decision 123: a change of the system under test is not a change of the policy).
 *
 * Nothing machine-local goes in: no endpoint (a base URL reads the process's environment), no core version, lockfile or
 * `tsconfig` (the baseline's runtime records them on their own). A part that cannot be established — a class whose
 * closure may miss code, a knowledge base with neither `version` nor `fingerprint()` — is `unpinned`, and then there is
 * no digest: the suite is never skipped on a guess.
 */

/** The code of the transport provider of a model slot and of each hop of its fallback chain that has no driver (a class the application's own code is). */
export function transportCodeParts(
  world: TargetWorld,
  slot: string,
  providerName: string,
  parts: Parts,
  unpinned: Unpinned,
): void {
  const providers = providersOf(world.assembled);
  const seen = new Set<Class>();
  let cls = providers.get(providerName);
  if (cls === undefined) {
    unpinned[`transport:${slot}:0`] = `${providerName} is not a @ModelProvider of the application`;
    return;
  }
  for (let hop = 0; cls !== undefined && !seen.has(cls); hop += 1) {
    seen.add(cls);
    const options = modelProviderOf(cls);
    if (options.driver === undefined)
      codePart(world, `transport:${slot}:${String(hop)}`, cls, parts, unpinned);
    cls = fallbackOf(options)?.provider;
  }
}

/** The version of what the digest covers; a change of the parts is a new version. */
export const TARGET_DIGEST_VERSION = 1;

/** The identity of a node suite's target: the digest, or why there is none. */
export interface TargetIdentity {
  /** `undefined` while any part is `unpinned`. */
  readonly digest?: string;
  /** Part name → why it cannot be established; empty with a digest. */
  readonly unpinned: Readonly<Record<string, string>>;
}

/** What the target rests on, as named parts and the parts that cannot be established; `undefined` for a suite that has no node target. */
export async function targetPartsOf(
  world: TargetWorld,
  meta: EvalSuiteMeta,
): Promise<{ readonly parts: Parts; readonly unpinned: Unpinned } | undefined> {
  const node = nodeOf(meta);
  if (node === undefined) return undefined;
  const { target, kind } = node;
  const parts: Parts = {};
  const unpinned: Unpinned = {};
  const profile = profileManifestOf(world.assembled);
  parts["runtime:config"] = profile.runtimeConfigHash;
  await dependencyPartsOf(world, target, parts, unpinned);
  const suffix = `/${kind === ComponentKind.Agent ? "agent" : "router"}:${idOf(target)}`;
  for (const [key, model] of Object.entries(profile.models)) {
    if (!key.endsWith(suffix)) continue;
    parts[`model:${key}`] = model.modelIdentityDigest;
    transportCodeParts(world, key, model.provider, parts, unpinned);
  }
  for (const [key, prompt] of Object.entries(profile.prompts))
    if (key.endsWith(suffix)) parts[`prompt:${key}`] = prompt.renderedPromptDigest;
  return { parts, unpinned };
}

/** The identity of the target of `meta`; `undefined` for a suite that has none (a workflow suite, or a target that is not an `@Agent` or `@Router`). */
export async function targetIdentityOf(
  world: TargetWorld,
  meta: EvalSuiteMeta,
): Promise<TargetIdentity | undefined> {
  const found = await targetPartsOf(world, meta);
  if (found === undefined) return undefined;
  const { parts, unpinned } = found;
  return Object.keys(unpinned).length > 0
    ? { unpinned }
    : { digest: canonicalDigest({ version: TARGET_DIGEST_VERSION, parts }), unpinned };
}
