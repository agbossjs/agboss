import { ConfigError } from "../core/error-families/config-errors.js";
import type { SecretSourceProvider, SecretValueLease } from "../environments/secret-runtime.js";
import type { SecretRef, OptionalSecretRef } from "../environments/env-ref.js";
import { isRecord } from "../models/calls/event-stream.js";
import type { TextSetting } from "../models/model-driver.js";
import { seconds, type Milliseconds, type Ttl } from "../units/index.js";
import { AwsAuth } from "./auth-descriptors.js";
import { awsSettingsOf } from "./auth-settings.js";
import { AwsCredentialSource } from "./aws-credentials.js";
import { prefixed, required, resolvedAwsOf } from "./db-auth-resolve.js";
import {
  DEFAULT_REFRESH_INTERVAL,
  type RefreshInterval,
  type SecretDriver,
  type SecretDriverContext,
} from "./secret-driver.js";
import { secretRequest, SecretStoreError } from "./secret-request.js";
import { secureEndpointOf } from "./secure-endpoint.js";
import { readTokenFile } from "./token-file.js";
import { VaultClient, type VaultLogin } from "./vault-auth.js";

/**
 * HashiCorp Vault's KV engine with no SDK (#1619): version 2 (`<mount>/data/<id>`, a `?version=` on request) or 1
 * (`<mount>/<id>`), under a static token, a Kubernetes service account's JWT (`auth/<mount>/login`) or an AWS IAM login.
 * The answer is the secret's data object as text; a binding that names no key reads `value`, or the only key.
 */

export type VaultAuth =
  | { readonly kind: "token"; readonly token: SecretRef }
  | {
      readonly kind: "kubernetes";
      readonly role: TextSetting;
      /** Default `kubernetes`. */
      readonly mount?: string;
      /** Default the service account's projected token. */
      readonly jwtPath?: TextSetting;
    }
  | {
      readonly kind: "aws-iam";
      readonly role: TextSetting;
      /** Default `aws`. */
      readonly mount?: string;
      /** The value of `X-Vault-AWS-IAM-Server-ID`. */
      readonly headerValue?: TextSetting;
      /** Default `AwsAuth.iam()`. */
      readonly awsAuth?: AwsAuth;
    };

export interface VaultSecretOptions {
  readonly address: TextSetting;
  readonly namespace?: TextSetting;
  readonly auth: VaultAuth;
  /** Default `{ mount: "secret", kvVersion: 2 }`. */
  readonly engine?: { readonly mount?: string; readonly kvVersion?: 1 | 2 };
  /** Default fifteen minutes; `Ttl.Forever` pins the secret. */
  readonly refreshInterval?: RefreshInterval;
  /** How long one request may take; default ten seconds. */
  readonly timeout?: Milliseconds;
}

type Resolved = Readonly<Record<string, string | undefined>>;

const WHAT = "Vault";
const NO_VALUE = `${WHAT} answered no secret value`;
const SERVICE_ACCOUNT_JWT = "/var/run/secrets/kubernetes.io/serviceaccount/token";

/** The settings and secrets of the login, by the keys `create` is given them under. */
function loginFields(auth: VaultAuth): {
  parameters: Record<string, TextSetting>;
  secrets: Record<string, SecretRef | OptionalSecretRef>;
  label: string;
} {
  if (auth.kind === "token")
    return { parameters: {}, secrets: { "vault.token": auth.token }, label: "token" };
  if (auth.kind === "kubernetes")
    return {
      parameters: {
        "vault.role": auth.role,
        ...(auth.jwtPath === undefined ? {} : { "vault.jwtPath": auth.jwtPath }),
      },
      secrets: {},
      label: "kubernetes",
    };
  const aws = awsSettingsOf(auth.awsAuth ?? AwsAuth.iam());
  return {
    parameters: {
      "vault.role": auth.role,
      ...(auth.headerValue === undefined ? {} : { "vault.headerValue": auth.headerValue }),
      ...prefixed("aws.", aws.parameters),
    },
    secrets: prefixed("aws.", aws.secrets),
    label: "aws-iam",
  };
}

function loginOf(
  auth: VaultAuth,
  resolved: Resolved,
  context: SecretDriverContext,
  address: URL,
): VaultLogin {
  if (auth.kind === "token") return { kind: "token", token: required(resolved, "vault.token") };
  const role = required(resolved, "vault.role");
  if (auth.kind === "kubernetes") {
    const path = resolved["vault.jwtPath"] ?? SERVICE_ACCOUNT_JWT;
    const read = context.readFile ?? readTokenFile;
    return {
      kind: "kubernetes",
      mount: auth.mount ?? "kubernetes",
      role,
      jwt: () => read(path, "VaultSecretProvider jwtPath"),
    };
  }
  if (resolved["vault.headerValue"] === undefined && address.protocol !== "http:")
    throw new ConfigError.Option({
      message:
        "VaultSecretProvider: an AWS IAM login to a Vault that is not on this machine needs headerValue (X-Vault-AWS-IAM-Server-ID): without it the signed request can be replayed against the real Vault by whoever receives it",
    });
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth.awsAuth ?? AwsAuth.iam(), resolved),
    region: "us-east-1",
    environment: context.environment,
    fetch: context.fetch,
    clock: context.clock,
  });
  return {
    kind: "aws-iam",
    mount: auth.mount ?? "aws",
    role,
    serverId: resolved["vault.headerValue"],
    keys,
  };
}

/** The secret's data object as text, its version, and the lease Vault gave it. */
function leaseOf(text: string, kvVersion: 1 | 2): SecretValueLease {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // no cause: the parser's message quotes the text
    throw new SecretStoreError({ message: NO_VALUE });
  }
  const outer = isRecord(body) ? body.data : undefined;
  const data = kvVersion === 2 && isRecord(outer) ? outer.data : outer;
  if (!isRecord(data)) throw new SecretStoreError({ message: NO_VALUE });
  const metadata = kvVersion === 2 && isRecord(outer) ? outer.metadata : undefined;
  const version =
    isRecord(metadata) && typeof metadata.version === "number"
      ? String(metadata.version)
      : undefined;
  const lease = isRecord(body) ? body.lease_duration : undefined;
  return {
    value: JSON.stringify(data),
    version,
    ttl: typeof lease === "number" && lease > 0 ? seconds(lease) : undefined,
  };
}

function storeOf(
  options: VaultSecretOptions,
  resolved: Resolved,
  context: SecretDriverContext,
): SecretSourceProvider {
  const timeout = options.timeout ?? seconds(10);
  const address = secureEndpointOf(
    required(resolved, "address"),
    "VaultSecretProvider address",
    "option",
  );
  const mount = options.engine?.mount ?? "secret";
  const kvVersion = options.engine?.kvVersion ?? 2;
  const client = new VaultClient({
    address,
    namespace: resolved.namespace,
    login: loginOf(options.auth, resolved, context, address),
    fetch: context.fetch,
    clock: context.clock,
    timeout,
    signal: context.signal,
  });
  return {
    kind: "vault",
    describes: WHAT,
    defaultJsonKey: "value",
    async resolve(target, call) {
      const headers = await client.headers();
      const segments = target.secretId.split("/");
      // a path segment of nothing, `.` or `..` would take the token to another path of Vault
      if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
        throw new SecretStoreError({ message: WHAT + " secret id has an empty, . or .. segment" });
      const id = segments.map(encodeURIComponent).join("/");
      const query =
        kvVersion === 2 && target.version !== undefined
          ? `?version=${encodeURIComponent(target.version)}`
          : "";
      const path = kvVersion === 2 ? `/v1/${mount}/data/${id}${query}` : `/v1/${mount}/${id}`;
      const text = await secretRequest({
        fetch: call.fetch,
        clock: call.clock,
        signal: call.signal,
        timeout,
        what: WHAT,
        url: `${address.origin}${path}`,
        init: { method: "GET", headers },
      }).catch((error: unknown) => {
        if (error instanceof SecretStoreError && error.status === 403)
          client.rejected(headers["x-vault-token"] ?? "");
        throw error;
      });
      return leaseOf(text, kvVersion);
    },
  };
}

export function VaultSecretProvider(options: VaultSecretOptions): SecretDriver {
  const fields = loginFields(options.auth);
  return Object.freeze({
    kind: "vault",
    describes: `vault (${fields.label})`,
    refreshInterval: options.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
    isImmutableVersion: (version) =>
      (options.engine?.kvVersion ?? 2) === 2 && /^[1-9]\d*$/.test(version),
    parameters: Object.freeze({
      address: options.address,
      ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
      ...fields.parameters,
    }),
    secrets: Object.freeze(fields.secrets),
    create: (resolved, context) => storeOf(options, resolved, context),
  } satisfies SecretDriver);
}
