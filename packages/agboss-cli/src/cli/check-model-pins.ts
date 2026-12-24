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
 * read, each hop of its fallback chain too, by the manifest's own grammar of a pinned name. A trigger that attests,
 * `protected` and `release` refuse an alias (exit 7, `failedStage: "models"`); any other trigger, and a project with
 * no `gates.yaml`, is warned. `models.allowUnpinnedAliases` lets a named model be an alias, with the reason. Offline.
 */

const CODE = "model.unpinned-alias";

/** The triggers whose build is shipped: an alias stops them, whether they attest or not. */
const ENFORCING: ReadonlySet<Trigger> = new Set<Trigger>(["protected", "release"]);

/** Whether an alias fails the gate: what a trigger attests holds none without a reason. Elsewhere it is a warning. */
export const arePinsEnforced = ({
  policy,
  trigger,
}: Pick<GateDataTarget, "policy" | "trigger">): boolean =>
  policy !== undefined && (ENFORCING.has(trigger) || policy.gates?.[trigger]?.attest !== undefined);

/** One place that names a model by an alias: a slot, or a hop of its fallback chain. */
interface AliasUse {
  readonly model: string;
  readonly place: string;
  readonly isHop: boolean;
}

/** The aliases of one profile's slots, with the places that use them. */
function aliasUsesOf(models: Readonly<Record<string, ManifestModel>>): readonly AliasUse[] {
  return Object.entries(models).flatMap(([slot, model]) =>
    [
      { ...model, place: slot, isHop: false },
      ...model.fallbackChain.map((hop) => ({
        ...hop,
        place: `${slot} fallback ${hop.provider}`,
        isHop: true,
      })),
    ]
      .filter((one) => one.snapshotKind === SnapshotKind.UnversionedAlias)
      .map(({ model: name, place, isHop }) => ({ model: name, place, isHop })),
  );
}

/** What to do about an alias: a slot can name a `modelSnapshot`, a fallback hop has none. */
function adviceOf(uses: readonly AliasUse[]): string {
  const allow = `allow it with a reason under models.allowUnpinnedAliases in ${GATES_FILE}`;
  if (uses.every((one) => one.isHop))
    return `name a dated or versioned model for the hop, or ${allow}`;
  const except = uses.some((one) => one.isHop) ? " (a fallback hop has none)" : "";
  return `name a dated or versioned model, set the slot's modelSnapshot in the profile${except}, or ${allow}`;
}

/** One message per alias no exemption of the policy names, over the profiles read. */
export function unpinnedAliasMessagesOf(
  profiles: readonly Pick<AssembledApplication, "workflows" | "profileSelection">[],
  policy: GatesPolicy | undefined,
): readonly string[] {
  const allowed = new Set(policy?.models?.allowUnpinnedAliases?.map((one) => one.model));
  const uses = new Map<string, AliasUse[]>();
  for (const assembled of profiles)
    for (const use of aliasUsesOf(manifestModelsOf(assembled)))
      if (!allowed.has(use.model))
        uses.set(use.model, [
          ...(uses.get(use.model) ?? []),
          { ...use, place: `${profileKeyOf(assembled)}: ${use.place}` },
        ]);
  return [...uses].map(
    ([model, places]) =>
      `${model} is an alias: the provider can change the model it names (${places.map((one) => one.place).join("; ")}) — ${adviceOf(places)}`,
  );
}

/** What a trigger that does not refuse an alias says of each, for the profile the command runs under. */
export const pinWarningsOf = (
  target: Pick<GateCheckTarget, "policy" | "trigger" | "assembled">,
): readonly string[] =>
  arePinsEnforced(target)
    ? []
    : unpinnedAliasMessagesOf([target.assembled], target.policy).map((one) => `[${CODE}] ${one}`);

/** The profiles whose models the trigger ships, and why one of them cannot be read. */
interface ShippedProfiles {
  readonly read: readonly AssembledApplication[];
  readonly problems: readonly CheckProblem[];
}

/**
 * The profiles whose models the trigger ships: those it attests, else the one the command runs under. An attested
 * profile that does not assemble is a problem of this check, with its cause: nothing vouches for its models.
 */
async function shippedProfilesOf(target: GateCheckTarget): Promise<ShippedProfiles> {
  const { assembled, context, file, policy, trigger } = target;
  const attests = [...new Set((policy?.gates?.[trigger]?.attest ?? []).map(canonicalProfileKeyOf))];
  if (attests.length === 0) return { read: [assembled], problems: [] };
  const active = profileKeyOf(assembled);
  const loaded = await loadCliApplication(context);
  const read: AssembledApplication[] = [];
  const problems: CheckProblem[] = [];
  for (const profile of attests) {
    if (profile === active) {
      read.push(assembled);
      continue;
    }
    const assembly = await assemble(file, () =>
      assembleApplication(context, loaded, profile, { withoutSecrets: true }),
    );
    if (assembly.kind === "ok") read.push(assembly.assembled);
    else
      problems.push(
        ...assembly.problems.map((one) => ({
          ...one,
          message: `the models of profile ${profile} cannot be read, it does not assemble: ${one.message}`,
        })),
      );
  }
  return { read, problems };
}

/** The check, as `GATE_CHECKS` lists it: it assembles the application, so `--pr` defers it. */
export const MODEL_PINS_CHECK: GateCheck = {
  name: "model-pins",
  stage: "models",
  isActive: arePinsEnforced,
  run: async (target): Promise<readonly CheckProblem[]> => {
    const { read, problems } = await shippedProfilesOf(target);
    const aliases = unpinnedAliasMessagesOf(read, target.policy);
    return [...problems, ...aliases.map((message) => ({ file: target.file, code: CODE, message }))];
  },
};
