import type { RefreshInterval, SecretDriver } from "../cloud/secret-driver.js";
import { resolveReferences } from "../environments/define-env.js";
import { invalidValueError } from "../environments/environment-rules.js";
import type { SecretKeyBinding } from "../environments/overrides.js";
import { Secret } from "../environments/secret.js";
import {
  DEFAULT_STORE_TIMEOUT,
  type SecretBinding,
  type SecretSourceProvider,
} from "../environments/secret-runtime.js";
import { Ttl, type Milliseconds } from "../units/index.js";
import { isVouchedPin, selectorOf, variableOfBinding } from "./secret-coordinates.js";
import type { SecretRotationOptions } from "./secret-rotation.js";

/** The stores and the bindings of an application as the rotation takes them (#1619): every `env(…)` in them read from the process, once. */

/** What the stores are made with besides the options: the signal that stops their requests when the application closes. */
interface StoreSignal {
  readonly signal: AbortSignal;
}

const isDriver = (source: SecretKeyBinding["source"]): source is SecretDriver => "create" in source;

/** A store as the manager asks it, and how often; a driver's settings are read from the process first. */
export function storeOf(
  source: SecretKeyBinding["source"],
  options: SecretRotationOptions & StoreSignal,
): { provider: SecretSourceProvider; interval: RefreshInterval | undefined } {
  if (!isDriver(source)) return { provider: source, interval: undefined };
  const settings = resolveReferences(
    { ...source.parameters, ...source.secrets },
    options.processEnv,
    `the secrets store ${source.describes}`,
  );
  const resolved = Object.fromEntries(
    Object.entries(settings).map(([name, value]) => [
      name,
      value instanceof Secret ? value.reveal() : typeof value === "string" ? value : undefined,
    ]),
  );
  const { clock, fetch, processEnv } = options;
  return {
    provider: source.create(resolved, {
      clock,
      fetch,
      environment: processEnv,
      signal: options.signal,
    }),
    interval: source.refreshInterval,
  };
}

/** An interval as the manager takes it: a variable it names is read now, and an unset one fails the start naming it. */
function intervalOf(
  given: RefreshInterval | undefined,
  options: SecretRotationOptions,
): Milliseconds | Ttl.Forever | undefined {
  if (given === undefined || typeof given !== "object") return given;
  const { interval } = resolveReferences(
    { interval: given },
    options.processEnv,
    "a secrets refresh interval",
  );
  return interval as Milliseconds | Ttl.Forever;
}

/** Refuses a `versionId` of a driver that reads none. */
function assertVersionIdTaken({ key, source, target }: SecretKeyBinding): void {
  if (selectorOf(target)?.versionId === undefined || !isDriver(source)) return;
  if (source.supportsVersionId !== true)
    throw invalidValueError(
      `${key}: ${source.describes} takes no versionId (only AWS Secrets Manager does): a version it does not read would pin nothing`,
    );
}

/** Whether stored data is sealed under the binding's secret. */
const isSealing = (keyed: SecretKeyBinding, sealing: SecretRotationOptions["sealing"]): boolean =>
  sealing?.has(variableOfBinding(keyed)) === true;

/** Whether the binding is never asked again: its content never changes, or stored data is sealed under what the start read. */
const isAskedOnce = (keyed: SecretKeyBinding, sealing: SecretRotationOptions["sealing"]): boolean =>
  isVouchedPin(keyed) || isSealing(keyed, sealing);

/** How long one fetch may take: a driver bounds each of its own requests; a store of one's own is bounded here. */
const timeoutOf = ({ timeout, source }: SecretKeyBinding): Milliseconds | undefined =>
  timeout ?? (isDriver(source) ? undefined : DEFAULT_STORE_TIMEOUT);

/** The manager's binding of one key: its store, its secret's id (an `env(…)` read now), key and version. */
export function bindingOf(
  keyed: SecretKeyBinding,
  store: ReturnType<typeof storeOf>,
  options: SecretRotationOptions,
): SecretBinding {
  const { key, target } = keyed;
  const selector = selectorOf(target);
  assertVersionIdTaken(keyed);
  const settings = resolveReferences(
    { secretId: selector === undefined ? target : selector.secretId },
    options.processEnv,
    `the secret of ${key}`,
  );
  return {
    key,
    provider: store.provider,
    secretId: settings.secretId as string,
    jsonKey: selector?.jsonKey,
    version: selector?.version,
    versionId: selector?.versionId,
    isSealing: isSealing(keyed, options.sealing),
    timeout: timeoutOf(keyed),
    refreshInterval: isAskedOnce(keyed, options.sealing)
      ? Ttl.Forever
      : intervalOf(keyed.refreshInterval ?? store.interval, options),
  };
}
