import {
  canonicalProfileKeyOf,
  manifestModelsOf,
  profileKeyOf,
  SnapshotKind,
  type AssembledApplication,
  type ManifestModel,
} from "@agboss/core/internal";
import { assemble, type CheckProblem } from "./check-problems.js";
import { assembleApplication, loadCliApplication } from "./cli-application.js";
import type { GateCheck, GateCheckTarget, GateDataTarget } from "./gate-check.js";
import { GATES_FILE, type GatesPolicy, type Trigger } from "./gates-policy.js";

/**
 * `[model.unpinned-alias]` (#1461, decisions 63 and 67): a model named by an alias can become another model behind
 * the provider's back, so what the gate checked is not what runs. Every model slot the build manifest seals is
 * read, each hop of its fallback chain too, by the manifest's own grammar of a pinned name. `protected` and
 * `release` refuse an alias (exit 7, `failedStage: "models"`); any other trigger, and a project with no
 * `gates.yaml`, is warned. `models.allowUnpinnedAliases` lets a named model be an alias, with the reason. Offline.
 */

const CODE = "model.unpinned-alias";

/** The triggers whose build is attested or shipped: an alias stops them. */
const ENFORCING: ReadonlySet<Trigger> = new Set<Trigger>(["protected", "release"]);

/** Whether an alias fails the gate; elsewhere it is a warning. */
export const arePinsEnforced = ({
  policy,
  trigger,
}: Pick<GateDataTarget, "policy" | "trigger">): boolean =>
  policy !== undefined && ENFORCING.has(trigger);

/** The aliases of one profile's slots: each model's name with the places that use it. */
function aliasUsesOf(
  models: Readonly<Record<string, ManifestModel>>,
): readonly (readonly [model: string, use: string])[] {
  return Object.entries(models).flatMap(([slot, model]) =>
    [
      { ...model, use: slot },
      ...model.fallbackChain.map((hop) => ({ ...hop, use: `${slot} fallback ${hop.provider}` })),
    ]
      .filter((one) => one.snapshotKind === SnapshotKind.UnversionedAlias)
      .map((one) => [one.model, one.use] as const),
  );
}

/** One message per alias no exemption of the policy names, over the profiles read. */
export function unpinnedAliasMessagesOf(
  profiles: readonly Pick<AssembledApplication, "workflows" | "profileSelection">[],
  policy: GatesPolicy | undefined,
): readonly string[] {
  const allowed = new Set(policy?.models?.allowUnpinnedAliases?.map((one) => one.model));
  const uses = new Map<string, string[]>();
  for (const assembled of profiles)
    for (const [model, use] of aliasUsesOf(manifestModelsOf(assembled)))
      if (!allowed.has(model))
        uses.set(model, [...(uses.get(model) ?? []), `${profileKeyOf(assembled)}: ${use}`]);
  return [...uses].map(
    ([model, places]) =>
      `${model} is an alias: the provider can change the model it names (${places.join("; ")}) — name a dated or versioned model, set the slot's modelSnapshot in the profile, or allow it with a reason under models.allowUnpinnedAliases in ${GATES_FILE}`,
  );
}

/** What a trigger that does not refuse an alias says of each, for the profile the command runs under. */
export const pinWarningsOf = (
  target: Pick<GateCheckTarget, "policy" | "trigger" | "assembled">,
): readonly string[] =>
  arePinsEnforced(target)
    ? []
    : unpinnedAliasMessagesOf([target.assembled], target.policy).map((one) => `[${CODE}] ${one}`);

/**
 * The profiles whose models the trigger ships: those it attests, else the one the command runs under. A profile that
 * does not assemble is said, not passed over in silence: no build of it can be attested, the `build` stage refuses it.
 */
async function shippedProfilesOf(target: GateCheckTarget): Promise<AssembledApplication[]> {
  const { assembled, context, file, policy, trigger } = target;
  const attests = [...new Set((policy?.gates?.[trigger]?.attest ?? []).map(canonicalProfileKeyOf))];
  const active = profileKeyOf(assembled);
  if (attests.length === 0) return [assembled];
  const loaded = await loadCliApplication(context);
  const found: AssembledApplication[] = [];
  for (const profile of attests) {
    if (profile === active) {
      found.push(assembled);
      continue;
    }
    const assembly = await assemble(file, () =>
      assembleApplication(context, loaded, profile, { withoutSecrets: true }),
    );
    if (assembly.kind === "ok") found.push(assembly.assembled);
    else
      context.say(
        `warning: the models of profile ${profile} are not checked, it does not assemble: ${assembly.problems.map((one) => one.message).join("; ")}`,
      );
  }
  return found;
}

/** The check, as `GATE_CHECKS` lists it: it assembles the application, so `--pr` defers it. */
export const MODEL_PINS_CHECK: GateCheck = {
  name: "model-pins",
  stage: "models",
  isActive: arePinsEnforced,
  run: async (target): Promise<readonly CheckProblem[]> =>
    unpinnedAliasMessagesOf(await shippedProfilesOf(target), target.policy).map((message) => ({
      file: target.file,
      code: CODE,
      message,
    })),
};
