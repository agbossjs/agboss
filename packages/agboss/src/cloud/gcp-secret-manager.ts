import { GcpAuth } from "./auth-descriptors.js";
import { gcpSettingsOf } from "./auth-settings.js";
import { crc32c } from "./crc32c.js";
import { prefixed, required, resolvedGcpOf } from "./db-auth-resolve.js";
import { GcpTokenSource } from "./gcp-auth.js";
import {
  DEFAULT_REFRESH_INTERVAL,
  type RefreshInterval,
  type SecretDriver,
  type SecretDriverContext,
} from "./secret-driver.js";
import { GCP_SECRETS_ENDPOINT } from "./secret-places.js";
import {
  ownStoreError,
  secretRequest,
  SecretStoreError,
  withCredential,
} from "./secret-request.js";
import { secureEndpointOf } from "./secure-endpoint.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { TextSetting } from "../models/model-driver.js";
import { CLOUD_PLATFORM_SCOPE } from "../models/gemini/vertex-jwt-auth.js";
import { isRecord } from "../models/calls/event-stream.js";
import type { SecretSourceProvider, SecretValueLease } from "../environments/secret-runtime.js";

/**
 * Google Secret Manager with no SDK (#1619): `versions/<version>:access` over REST, as the bearer of `GcpAuth` (the
 * workload's identity by default). The payload is decoded from base64 and, when Google sends its CRC-32C, checked
 * against it; a bearer the API refused (401) is not used again.
 */

export interface GcpSecretManagerOptions {
  readonly project: TextSetting;
  /** Default `GcpAuth.workloadIdentity()`. */
  readonly auth?: GcpAuth;
  /** A local emulator or a private endpoint; default `https://secretmanager.googleapis.com`. */
  readonly endpoint?: TextSetting;
  /** Default fifteen minutes; `Ttl.Forever` asks once, at start: it pins no version. */
  readonly refreshInterval?: RefreshInterval;
  /** How long one request may take; default ten seconds. */
  readonly timeout?: Milliseconds;
}

const WHAT = "GCP Secret Manager";
const NO_VALUE = `${WHAT} answered no secret value`;

/** A path segment as it is sent; `.` and `..` would take the bearer to another path of the API. */
function segmentOf(text: string, what: string): string {
  if (text === "" || text === "." || text === "..")
    throw ownStoreError({ message: `${WHAT} ${what} is empty, . or ..` });
  return encodeURIComponent(text);
}

/** The secret's text from an answer, its checksum verified when there is one. */
function leaseOf(text: string): SecretValueLease {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // no cause: the parser's message quotes the text
    throw ownStoreError({ message: NO_VALUE });
  }
  const payload = isRecord(body) ? body.payload : undefined;
  const data = isRecord(payload) ? payload.data : undefined;
  if (typeof data !== "string") throw ownStoreError({ message: NO_VALUE });
  const bytes = Buffer.from(data, "base64");
  const checksum = isRecord(payload) ? payload.dataCrc32c : undefined;
  const isText = typeof checksum === "string" || typeof checksum === "number";
  if (checksum !== undefined && !(isText && String(checksum) === String(crc32c(bytes))))
    throw ownStoreError({ message: `${WHAT} answered a payload that fails its checksum` });
  return { value: bytes.toString("utf8") };
}

function storeOf(
  auth: GcpAuth,
  resolved: Readonly<Record<string, string | undefined>>,
  timeout: Milliseconds,
  context: SecretDriverContext,
): SecretSourceProvider {
  const project = segmentOf(required(resolved, "project"), "project");
  const endpoint = secureEndpointOf(
    resolved.endpoint ?? GCP_SECRETS_ENDPOINT,
    "GcpSecretManagerProvider endpoint",
    "option",
  );
  const tokens = new GcpTokenSource({
    auth: resolvedGcpOf(auth, resolved, CLOUD_PLATFORM_SCOPE),
    fetch: context.fetch,
    clock: context.clock,
  });
  return {
    kind: "gcp-secret-manager",
    describes: WHAT,
    async resolve(target, call) {
      const secretId = segmentOf(target.secretId, "secret id");
      const token = await withCredential(WHAT, call.signal, () => tokens.token());
      const path = `/v1/projects/${project}/secrets/${secretId}/versions/${encodeURIComponent(target.version ?? "latest")}:access`;
      const text = await secretRequest({
        fetch: call.fetch,
        clock: call.clock,
        signal: call.signal,
        timeout,
        what: WHAT,
        url: `${endpoint.origin}${path}`,
        init: { method: "GET", headers: { authorization: `Bearer ${token}` } },
      }).catch((error: unknown) => {
        if (error instanceof SecretStoreError && error.status === 401) tokens.rejected(token);
        throw error;
      });
      return leaseOf(text);
    },
  };
}

export function GcpSecretManagerProvider(options: GcpSecretManagerOptions): SecretDriver {
  const auth = options.auth ?? GcpAuth.workloadIdentity();
  const settings = gcpSettingsOf(auth);
  const timeout = options.timeout ?? seconds(10);
  const credentials = settings.apiKey === undefined ? {} : { credentials: settings.apiKey };
  const place = {
    project: options.project,
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
  };
  return Object.freeze({
    kind: "gcp-secret-manager",
    describes: `gcp-secret-manager (${settings.label})`,
    refreshInterval: options.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
    isImmutableVersion: (version) => /^[1-9]\d*$/.test(version),
    place: Object.freeze(place),
    parameters: Object.freeze({
      ...place,
      ...prefixed("gcp.", settings.parameters),
    }),
    secrets: Object.freeze(prefixed("gcp.", { ...settings.secrets, ...credentials })),
    create: (resolved, context) => storeOf(auth, resolved, timeout, context),
  } satisfies SecretDriver);
}
