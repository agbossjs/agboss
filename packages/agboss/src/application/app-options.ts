import type { CreateAppOptions } from "../app/create-app-options.js";
import { shownValueOf } from "../core/shown-value.js";
import { ExecutionRole } from "../app/execution-role.js";

/** The options `createApp` takes (#834): a JavaScript caller's other keys are refused, never ignored. */
const APP_OPTIONS: readonly (keyof CreateAppOptions)[] = [
  "profile",
  "meterProvider",
  "tracerProvider",
  "loggerProvider",
  "handleSignals",
  "processEnv",
  "role",
  "canary",
];

const REFUSED = "infrastructure and settings go in @Application({ … }), test seams in testWith";

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);

/** `handleSignals` is a boolean and `processEnv` an object of variables — a JavaScript caller's others are refused. */
function checkedProcessOptions(given: CreateAppOptions): void {
  if (given.handleSignals !== undefined && typeof given.handleSignals !== "boolean") {
    throw new TypeError(
      `createApp's handleSignals is true or false — not ${shownValueOf(given.handleSignals)}`,
    );
  }
  if (
    given.processEnv !== undefined &&
    !isPlainObject(given.processEnv) &&
    given.processEnv !== process.env
  ) {
    throw new TypeError(
      `createApp's processEnv is an object of variables, as process.env — not ${shownValueOf(given.processEnv)}`,
    );
  }
}

/** `canary` is a boolean — a JavaScript caller's `"false"` would make a canary of the primary (#1665). */
function checkedCanary(given: CreateAppOptions): void {
  if (given.canary !== undefined && typeof given.canary !== "boolean")
    throw new TypeError(`createApp's canary is true or false — not ${shownValueOf(given.canary)}`);
}

/** `role` is one of the `ExecutionRole` values — a JavaScript caller's other text is refused (#1614). */
function checkedRole(given: CreateAppOptions): void {
  if (given.role === undefined) return;
  if (!(Object.values(ExecutionRole) as unknown[]).includes(given.role))
    throw new TypeError(
      `createApp's role is ExecutionRole.All, Ingress, Api or Worker — not ${shownValueOf(given.role)}`,
    );
}

/** The OpenTelemetry providers given, each only when it is. */
const telemetryOf = (
  given: CreateAppOptions,
): Pick<CreateAppOptions, "meterProvider" | "tracerProvider" | "loggerProvider"> => ({
  ...(given.meterProvider === undefined ? {} : { meterProvider: given.meterProvider }),
  ...(given.tracerProvider === undefined ? {} : { tracerProvider: given.tracerProvider }),
  ...(given.loggerProvider === undefined ? {} : { loggerProvider: given.loggerProvider }),
});

/**
 * `createApp`'s options as a fresh object of its keys only (#834) — so no seam reaches the
 * build through an inherited, a non-enumerable or a symbol key either.
 */
export function productionOptionsOf(options: unknown): CreateAppOptions {
  if (!isPlainObject(options)) {
    throw new TypeError(
      `createApp takes an object of ${APP_OPTIONS.join(", ")} — not ${shownValueOf(options)}: ${REFUSED}`,
    );
  }
  const unknown = Reflect.ownKeys(options)
    .filter((key) => typeof key !== "string" || !(APP_OPTIONS as readonly string[]).includes(key))
    .map(String);
  if (unknown.length > 0) {
    throw new TypeError(
      `createApp takes only ${APP_OPTIONS.join(", ")} — not ${unknown.join(", ")}: ${REFUSED}`,
    );
  }
  const given = options as CreateAppOptions;
  checkedProcessOptions(given);
  checkedRole(given);
  checkedCanary(given);
  return {
    // a library takes no signals unasked (the CLI asks)
    handleSignals: given.handleSignals ?? false,
    ...(given.processEnv === undefined ? {} : { processEnv: given.processEnv }),
    ...(given.profile === undefined ? {} : { profile: given.profile }),
    ...telemetryOf(given),
    ...(given.role === undefined ? {} : { role: given.role }),
    ...(given.canary === undefined ? {} : { canary: given.canary }),
  };
}
