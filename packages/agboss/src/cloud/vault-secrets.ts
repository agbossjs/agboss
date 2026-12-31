import type {
  SecretSourceProvider,
  SecretTarget,
  SecretValueLease,
} from "../environments/secret-runtime.js";
import { isRecord } from "../models/calls/event-stream.js";
import type { TextSetting } from "../models/model-driver.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { required, type Resolved } from "./db-auth-resolve.js";
import {
  DEFAULT_REFRESH_INTERVAL,
  type RefreshInterval,
  type SecretDriver,
  type SecretDriverContext,
} from "./secret-driver.js";
import { ownStoreError, secretRequest, SecretStoreError } from "./secret-request.js";
import { secureEndpointOf } from "./secure-endpoint.js";
import { VaultClient } from "./vault-auth.js";
import { loginFields, loginOf, type VaultAuth } from "./vault-login.js";

export type { VaultAuth } from "./vault-login.js";

/**
 * HashiCorp Vault's KV engine with no SDK (#1619): version 2 (`<mount>/data/<id>`, a `?version=` on request) or 1
 * (`<mount>/<id>`), under a static token, a Kubernetes service account's JWT (`auth/<mount>/login`) or an AWS IAM login.
 * The answer is the secret's data object as text; a binding that names no key reads `value`, or the only key.
 */

export interface VaultSecretOptions {
  readonly address: TextSetting;
  readonly namespace?: TextSetting;
  readonly auth: VaultAuth;
  /** Default `{ mount: "secret", kvVersion: 2 }`. */
  readonly engine?: { readonly mount?: string; readonly kvVersion?: 1 | 2 };
  /** Default fifteen minutes; `Ttl.Forever` asks once, at start: it pins no version. */
  readonly refreshInterval?: RefreshInterval;
  /** How long one request may take; default ten seconds. */
  readonly timeout?: Milliseconds;
}

const WHAT = "Vault";
/** The key a binding that names none reads. */
const DEFAULT_JSON_KEY = "value";
const NO_VALUE = `${WHAT} answered no secret value`;
const DEFAULT_MOUNT = "secret";

const fieldOf = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

/** The secret's data object as text, its version, and the lease Vault gave it. */
function leaseOf(text: string, kvVersion: 1 | 2): SecretValueLease {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // no cause: the parser's message quotes the text
    throw ownStoreError({ message: NO_VALUE });
  }
  const outer = fieldOf(body, "data");
  // version 2 wraps the secret's own object with its metadata
  const data = kvVersion === 2 ? fieldOf(outer, "data") : outer;
  if (!isRecord(data)) throw ownStoreError({ message: NO_VALUE });
  const number = kvVersion === 2 ? fieldOf(fieldOf(outer, "metadata"), "version") : undefined;
  const lease = fieldOf(body, "lease_duration");
  return {
    value: JSON.stringify(data),
    version: typeof number === "number" ? String(number) : undefined,
    ttl: typeof lease === "number" && lease > 0 ? seconds(lease) : undefined,
  };
}

/** The path of `target` in the engine; one that would leave it is refused. */
function pathOf(target: SecretTarget, mount: string, kvVersion: 1 | 2): string {
  const segments = target.secretId.split("/");
  // a path segment of nothing, `.` or `..` would take the token to another path of Vault
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    throw ownStoreError({ message: WHAT + " secret id has an empty, . or .. segment" });
  const id = segments.map(encodeURIComponent).join("/");
  if (kvVersion === 1) return `/v1/${mount}/${id}`;
  const query =
    target.version === undefined ? "" : `?version=${encodeURIComponent(target.version)}`;
  return `/v1/${mount}/data/${id}${query}`;
}

/** The engine's mount: a path of Vault of its own, which one with an empty, `.` or `..` segment would leave. */
function mountOf(options: VaultSecretOptions): string {
  const mount = options.engine?.mount ?? DEFAULT_MOUNT;
  if (mount.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    throw new ConfigError.Option({
      message: "VaultSecretProvider: engine.mount has an empty, . or .. segment",
    });
  return mount;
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
  const mount = mountOf(options);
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
    defaultJsonKey: DEFAULT_JSON_KEY,
    async resolve(target, call) {
      const headers = await client.headers();
      const path = pathOf(target, mount, kvVersion);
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
          client.rejected(
            headers["x-vault-token"] ??
              // Stryker disable next-line StringLiteral: authenticated Vault requests always include x-vault-token
              "",
          );
        throw error;
      });
      return leaseOf(text, kvVersion);
    },
  };
}

const SHOWN_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** The address for a person: its origin, which is all a request uses of it — a login, a path or a query in the URL may hold a secret. */
function shownAddressOf(address: TextSetting): string {
  if (typeof address !== "string") return `$${address.variable}`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  return url !== undefined && SHOWN_PROTOCOLS.has(url.protocol) ? url.origin : "(invalid address)";
}

export function VaultSecretProvider(options: VaultSecretOptions): SecretDriver {
  const fields = loginFields(options.auth);
  const mount = options.engine?.mount ?? DEFAULT_MOUNT;
  const store = `vault ${shownAddressOf(options.address)}`;
  const place = {
    address: options.address,
    ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
  };
  return Object.freeze({
    kind: "vault",
    describes: `${store} (${fields.label})`,
    describesSecret: (id) => `${store} (${mount}/${id}) via ${fields.label}`,
    refreshInterval: options.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
    isImmutableVersion: (version) =>
      (options.engine?.kvVersion ?? 2) === 2 && /^[1-9]\d*$/.test(version),
    defaultJsonKey: DEFAULT_JSON_KEY,
    place: Object.freeze({ ...place, mount }),
    parameters: Object.freeze({
      ...place,
      ...fields.parameters,
    }),
    secrets: Object.freeze(fields.secrets),
    create: (resolved, context) => storeOf(options, resolved, context),
  } satisfies SecretDriver);
}
