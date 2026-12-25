import type { AssembledApplication } from "./assemble.js";
import { OptionalSecretReference, Secret, variableOfSecret } from "../environments/secret.js";
import { SHORTEST_SECRET } from "../models/echoed-secrets.js";
import { referencesOf, storeReferencesOf } from "./referenced-variables.js";

/** A secret whose configured value is too short to be scrubbed from echoed provider responses (#1843). */
export interface ShortSecret {
  readonly variable: string;
  readonly field: string;
}

function secretValueOf(
  reference: Secret | OptionalSecretReference,
  variable: string,
  processEnv: NodeJS.ProcessEnv,
  resolved?: ReadonlyMap<unknown, Secret>,
): string | undefined {
  const held = resolved?.get(reference);
  if (held === undefined) return processEnv[variable];
  try {
    return held.reveal();
  } catch {
    return undefined;
  }
}

/**
 * Every secret reference whose configured value is non-empty and shorter than `SHORTEST_SECRET`
 * after trimming: such a value is never scrubbed from echoed provider responses (`echoed-secrets.ts`).
 * Names the field and variable, never the value.
 */
export function shortSecretsOf(
  assembled: AssembledApplication,
  processEnv: NodeJS.ProcessEnv,
  resolved?: ReadonlyMap<unknown, Secret>,
): readonly ShortSecret[] {
  const found: ShortSecret[] = [];
  const seen = new Set<string>();
  const all = [...referencesOf(assembled), ...storeReferencesOf(assembled)];
  for (const { path, reference } of all) {
    if (!(reference instanceof Secret || reference instanceof OptionalSecretReference)) continue;
    const variable = reference instanceof Secret ? variableOfSecret(reference) : reference.variable;
    const raw = secretValueOf(reference, variable, processEnv, resolved);
    if (raw === undefined || raw === "" || raw.trim().length >= SHORTEST_SECRET) continue;
    if (seen.has(variable)) continue;
    seen.add(variable);
    found.push({ variable, field: path });
  }
  return found;
}
