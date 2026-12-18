import type { Class } from "../components/injection.js";
import { nameOf } from "../components/name-of.js";
import { TestSetupError } from "./errors.js";
import type { CassetteHashes } from "./vcr-hashes.js";
import { VcrMode } from "./vcr-mode.js";

/**
 * The components a VCR run records anew (#1622): `vcr.targets` and `AGBOSS_VCR_TARGETS`, what they
 * make of the mode, and the check that the application has each of them.
 */

/**
 * The process variable that names the components to record anew (#1622): comma-separated component
 * `name`s (`refund-agent,triage-router`) — they are recorded again, their hashes unchanged or not,
 * while every other component replays. It narrows a recording mode (`Replay` and `Auto` become
 * `RecordStale`); `AGBOSS_VCR_MODE=replay` with it is `[vcr.targets-with-replay]`.
 */
export const VCR_TARGETS_VARIABLE = "AGBOSS_VCR_TARGETS";

/** The names `targets` and `AGBOSS_VCR_TARGETS` give: the classes by their `name`, the variable's split on commas. */
export function targetNamesOf(
  config: { readonly targets?: readonly (Class | string)[] | undefined },
  env: NodeJS.ProcessEnv,
): readonly string[] {
  const fromConfig = (config.targets ?? []).map((target) =>
    typeof target === "string" ? target : nameOf(target),
  );
  const fromEnv = (env[VCR_TARGETS_VARIABLE] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return [...new Set([...fromConfig, ...fromEnv])];
}

/**
 * The mode with targets (#1622): they record, so a mode that only replays — `Replay`, `Auto`, `Record` too,
 * which would drop what the other components recorded — becomes `RecordStale`; `UpdateMissing` keeps its
 * own rule. `AGBOSS_VCR_MODE=replay` with targets contradicts itself: `[vcr.targets-with-replay]`.
 */
export function withTargets(
  mode: VcrMode,
  fromEnv: VcrMode | undefined,
  targets: readonly string[],
): VcrMode {
  if (targets.length === 0 || mode === VcrMode.UpdateMissing) return mode;
  if (fromEnv === VcrMode.Replay)
    throw new TestSetupError({
      message: `[vcr.targets-with-replay] AGBOSS_VCR_MODE=replay replays every call, and the targets (${targets.join(", ")}) are to be recorded anew — drop one of them`,
    });
  return VcrMode.RecordStale;
}

/**
 * The components to record anew, each one the application has (#1622): `[vcr.unknown-target]` naming
 * the ones it does not. Known are the components with a recorded identity — agents, model routers and the
 * other model components (judges, guardrails, interpreters …).
 */
export function vcrTargetsOf(
  config: { readonly targets?: readonly (Class | string)[] | undefined },
  env: NodeJS.ProcessEnv,
  hashes: CassetteHashes,
): ReadonlySet<string> {
  const names = targetNamesOf(config, env);
  const unknown = names.filter((name) => !hashes.knows(name));
  if (unknown.length > 0)
    throw new TestSetupError({
      message: `[vcr.unknown-target] unknown VCR target ${unknown.map((name) => JSON.stringify(name)).join(", ")} — known model components: ${hashes.names().join(", ")}`,
    });
  return new Set(names);
}
