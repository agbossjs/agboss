import { GcpAuth } from "../../cloud/auth-descriptors.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import type { SecretRef } from "../../environments/env-ref.js";
import type { TextSetting } from "../model-driver.js";

/**
 * How a Vertex driver signs in (#1618): the `auth` it was given, or the 0.1.3 shorthand (`credentials` and `tokenUrl`,
 * which is `GcpAuth.serviceAccount(credentials, { tokenUrl })`), or the workload's own identity when it was given
 * neither. Two ways at once, or a `tokenUrl` with no key to exchange, is refused: none is picked silently.
 */
export interface VertexAuthOptions {
  readonly auth?: GcpAuth | undefined;
  readonly credentials?: SecretRef | undefined;
  readonly tokenUrl?: TextSetting | undefined;
}

/** The descriptor `options` mean, or a refusal naming `factory`. */
export function vertexAuthOf(factory: string, options: VertexAuthOptions): GcpAuth {
  const { auth, credentials, tokenUrl } = options;
  if (auth !== undefined) {
    if (credentials !== undefined || tokenUrl !== undefined)
      throw new ConfigError.ModelProvider({
        message: `${factory}: give auth, or credentials (with tokenUrl), not both`,
      });
    return auth;
  }
  if (credentials !== undefined) return GcpAuth.serviceAccount(credentials, { tokenUrl });
  if (tokenUrl !== undefined)
    throw new ConfigError.ModelProvider({
      message: `${factory}: tokenUrl needs credentials (or put it in GcpAuth.serviceAccount)`,
    });
  return GcpAuth.workloadIdentity();
}
