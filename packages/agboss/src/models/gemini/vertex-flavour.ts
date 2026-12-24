import type { GcpAuth } from "../../cloud/auth-descriptors.js";
import { GcpTokenSource, type ResolvedGcpAuth } from "../../cloud/gcp-auth.js";
import type { ProviderConnection } from "../handler.js";
import { secretOf, type GeminiFlavour } from "./gemini-handler.js";
import type { GeminiAuth } from "./gemini-transport.js";
import { serviceAccountOf } from "./vertex-credentials.js";

/** The `GcpAuth` of a driver with the settings and the secret its connection read, ready for a token source. */
function resolvedOf(auth: GcpAuth, connection: ProviderConnection): ResolvedGcpAuth {
  if (auth.kind === "workload-identity")
    return {
      kind: auth.kind,
      serviceAccountEmail: connection.parameters?.serviceAccountEmail,
      scopes: auth.scopes,
      metadataTimeout: auth.metadataTimeout,
    };
  return {
    kind: auth.kind,
    credentials: secretOf(connection, "VertexGeminiDriver", "service-account key"),
    tokenUrl: connection.parameters?.tokenUrl,
    scopes: auth.scopes,
    exchangeTimeout: auth.exchangeTimeout,
  };
}

/** An OAuth2 access token as the bearer of every request, renewed when the API refuses it. */
function bearerAuth(auth: GcpAuth, connection: ProviderConnection): GeminiAuth {
  /** The service-account key as it is now; a workload has none. */
  const keyOf = (): string | undefined =>
    auth.kind === "service-account" ? connection.apiKey : undefined;
  const sourceOf = (key: string | undefined) => ({
    key,
    source: new GcpTokenSource({
      auth: resolvedOf(auth, connection),
      // the raw transport: token requests have their own timeouts, never the model's retries, rate limit or breaker
      fetch: connection.send,
      clock: connection.clock,
      keyRefused: () => {
        if (key !== undefined) connection.credentialRefused?.(key);
      },
    }),
  });
  let held = sourceOf(keyOf());
  return {
    headers: async () => {
      // a rotated key signs the next exchange (#1619): the token of the old one ends with it
      const key = keyOf();
      if (key !== held.key) held = sourceOf(key);
      const token = await held.source.token();
      return { headers: { authorization: `Bearer ${token}` }, credential: token };
    },
    refused: (token) => {
      held.source.rejected(token);
    },
  };
}

/** Vertex AI: a service-account key (read and made to sign when the connection is checked) or the workload's identity. */
export function vertexFlavourOf(auth: GcpAuth): GeminiFlavour {
  return {
    authOf: (connection) => bearerAuth(auth, connection),
    check: (connection) => {
      if (auth.kind === "service-account" && connection.apiKey !== undefined)
        serviceAccountOf(connection.apiKey);
    },
  };
}
