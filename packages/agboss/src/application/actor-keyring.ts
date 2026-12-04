import { missingVariableError } from "../environments/environment-rules.js";
import { variableOfSecretRef } from "../environments/secret.js";
import { ActorKeyring } from "../infrastructure/actor-keys.js";
import { isActorKeyBound } from "../infrastructure/execution-erasure.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { targetOf } from "../app/store-call-bound.js";
import type { ApplicationPiiKey } from "./application-pii.js";
import { sealedInfrastructureOf } from "./sealed-infrastructure.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * The key an actor's anonymisation works under (#1471, #1453 decisions 118 and 122): the storage's own
 * `anonymisationSecret` when it names one (never rotated), else the application's PII key with the one it rotates
 * from; neither is none — an instance whose only key is its own (nothing tokenizes, no secret is set) anonymises
 * no actor, and its erasure request fails closed. A named secret whose variable is unset fails the start.
 */
export function actorKeyringOf(
  assembled: Pick<AssembledApplication, "name" | "storage">,
  env: NodeJS.ProcessEnv,
  piiKey: ApplicationPiiKey,
): ActorKeyring | undefined {
  const named = assembled.storage?.database?.meta.anonymisationSecret;
  if (named !== undefined) {
    const variable = variableOfSecretRef(named);
    const value = env[variable];
    if (value === undefined || value === "")
      throw missingVariableError(
        `${assembled.name}: @DatabaseStorage({ anonymisationSecret }) has no value — ${variable} is not set`,
      );
    return new ActorKeyring({ key: value });
  }
  return piiKey.isInstanceKey
    ? undefined
    : new ActorKeyring({ key: piiKey.key, previousKey: piiKey.previousKey });
}

/** The stores whose write guard works under `keyring`: told once, when the application starts. */
export function boundActorKeyring(
  infrastructure: Pick<Infrastructure, "records" | "pausedExecutions" | "executionHistory">,
  keyring: ActorKeyring,
): void {
  for (const store of [
    infrastructure.records,
    infrastructure.pausedExecutions,
    infrastructure.executionHistory,
  ]) {
    const target = targetOf(store);
    if (isActorKeyBound(target)) target.bindActorKeyring(keyring);
  }
}

/**
 * The instance's infrastructure with its checkpointer sealing what a checkpoint holds (#1401) and the actor key ring
 * told to every store whose writes it guards — and carried on it, for an erasure to anonymise under (#1471).
 */
export function keyedInfrastructureOf(
  infrastructure: Infrastructure,
  assembled: AssembledApplication,
  keys: { readonly env: NodeJS.ProcessEnv; readonly piiKey: ApplicationPiiKey },
): Infrastructure {
  const sealed = sealedInfrastructureOf(infrastructure, keys.piiKey, assembled);
  const actorKeyring = actorKeyringOf(assembled, keys.env, keys.piiKey);
  // Stryker disable next-line ConditionalExpression: equivalent — a store told no key keeps the none it had
  if (actorKeyring !== undefined) boundActorKeyring(sealed, actorKeyring);
  return { ...sealed, actorKeyring };
}
