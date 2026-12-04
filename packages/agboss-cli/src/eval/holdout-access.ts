import {
  createFilesystemHoldoutStore,
  holdoutCheckpointOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  type ChainAccess,
  type HoldoutStore,
} from "@agboss/core/internal";
import { textOption, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { readTrust } from "./trust-store.js";

/**
 * What every `agboss holdout` verb and the eval stage read before anything else (#1468): the holdout store (`--holdout-store`, else
 * `AGBOSS_HOLDOUT_STORE` of the process's own environment), the signers' registry and the signature level in force, and the pin of
 * the chain's head (`AGBOSS_HOLDOUT_CHECKPOINT`), required in CI. A refusal is always `eval.holdout-unavailable`, exit 8.
 */

/** The CLI's form of the holdout's refusal: the code and the reason word, and the command that says more. */
export const unavailableOf = (error: HoldoutUnavailableError): CliError =>
  new CliError("eval-blocked", error.code, error.message, {
    hint: "agboss holdout verify says what does not verify",
    nextCommand: "agboss holdout verify",
  });

/** Runs `work`, turning the holdout's refusal into the CLI's error. */
export async function withRefusal<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof HoldoutUnavailableError ? unavailableOf(error) : error;
  }
}

/** The directory of the store, when one is named. */
export function storeDirOf(context: CommandContext): string | undefined {
  const given =
    textOption(context.values, "holdout-store") ?? trustedEnvOf(context.io).AGBOSS_HOLDOUT_STORE;
  return given === undefined || given === "" ? undefined : given;
}

/** The store of the directory the command names. */
export function storeOf(context: CommandContext): HoldoutStore {
  const dir = storeDirOf(context);
  if (dir === undefined)
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.NoStore }));
  return createFilesystemHoldoutStore(dir);
}

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "false" && value !== "0";

/** The pin of the chain's head from the process's own environment. */
export function pinOfEnv(env: NodeJS.ProcessEnv): Pick<ChainAccess, "pin" | "requirePin"> {
  const checkpoint = env.AGBOSS_HOLDOUT_CHECKPOINT;
  return {
    ...(checkpoint === undefined || checkpoint === ""
      ? {}
      : { pin: holdoutCheckpointOf(checkpoint) }),
    // a chain cut back to an older state resets a budget; in CI the head must be pinned
    requirePin: isSet(env.CI),
  };
}

/** The store, the registry that verifies and the level in force: what a chain is read under. */
export function accessOf(context: CommandContext, root: string, store: HoldoutStore): ChainAccess {
  const trust = readTrust(context, root);
  const { registry } = trust;
  const broken = registry?.findings.find((one) => one.severity === "error");
  if (registry?.genesisHash === undefined || broken !== undefined)
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.StateInvalid }));
  return {
    store,
    registry,
    mode: trust.mode,
    now: () => new Date(),
    ...pinOfEnv(trustedEnvOf(context.io)),
  };
}
