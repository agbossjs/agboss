import { StoreError, StoreErrorKind } from "../core/error-families/store-errors.js";
import type { EnvOverrides } from "../environments/define-env.js";
import type { EnvContract } from "../environments/env-ref.js";
import { isResolvedSecret, Secret } from "../environments/secret.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { ResolvedSettings } from "./settings.js";
import type { AssembledStorage } from "./storage-assembly.js";
import { storageDriverOf, StorageRole, type StorageDriver } from "./storage-driver.js";

/**
 * The IAM login of a storage driver (`DatabaseAuthProvider`, #1619 AC5): read structurally so the
 * storage rules and `agboss describe` never load the cloud modules.
 *
 * These rules are an early report of what the url itself says (a password, TLS switched off). They are no
 * enforcement: the driver must itself refuse a login over TLS it has not checked, as the published stores do.
 */
export interface StorageIamAuth {
  readonly kind: string;
  readonly describes: string;
  readonly requiresTls: boolean;
}

/** Reads the `DatabaseAuthProvider` stored in a driver's `settings.auth`, when present. */
export function storageIamAuthOf(
  settings: Readonly<Record<string, unknown>>,
): StorageIamAuth | undefined {
  const auth = settings.auth;
  if (typeof auth !== "object" || auth === null) return undefined;
  const { kind, describes, requiresTls, createSource } = auth as Readonly<Record<string, unknown>>;
  if (
    typeof kind !== "string" ||
    typeof describes !== "string" ||
    typeof requiresTls !== "boolean" ||
    typeof createSource !== "function"
  )
    return undefined;
  return { kind, describes, requiresTls };
}

interface ParsedConnectionUrl {
  readonly protocol: string;
  readonly hasPassword: boolean;
  readonly params: URLSearchParams;
}

const MULTI_HOST_MONGO = /^(mongodb(?:\+srv)?):\/\/([^/?#]*)(?:\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/iu;

function hasAuthorityPassword(authority: string): boolean {
  const at = authority.lastIndexOf("@");
  if (at === -1) return false;
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(":");
  return colon !== -1 && userinfo.slice(colon + 1) !== "";
}

function parseConnectionUrl(url: string): ParsedConnectionUrl | undefined {
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    return {
      protocol: parsed.protocol,
      hasPassword: parsed.password !== "",
      params: parsed.searchParams,
    };
  }
  const match = MULTI_HOST_MONGO.exec(url);
  if (match === null) return undefined;
  return {
    protocol: `${(
      match[1] ??
      // Stryker disable next-line StringLiteral: regex group 1 is always captured on match
      ""
    ).toLowerCase()}:`,
    // Stryker disable next-line StringLiteral: match[2] is ([^/?#]*), always a string when the regex matches
    hasPassword: hasAuthorityPassword(match[2] ?? ""),
    // Stryker disable next-line StringLiteral: disablesTls only checks sslmode=disable, ssl=false/0, and tls=false/0
    params: new URLSearchParams(match[3] ?? ""),
  };
}

function disablesTls(parsed: ParsedConnectionUrl): boolean {
  if (parsed.protocol === "redis:") return true;
  for (const [rawKey, rawValue] of parsed.params) {
    const key = rawKey.toLowerCase();
    const value = rawValue.toLowerCase();
    if (key === "sslmode" && value === "disable") return true;
    if ((key === "ssl" || key === "tls") && (value === "false" || value === "0")) return true;
  }
  return false;
}

interface IamUrlProblem {
  readonly code: "storage.iam-url-has-password" | "storage.iam-tls-required";
  readonly message: string;
}

/** Checks a connection URL against an IAM auth provider without ever quoting the URL or password. */
function iamUrlProblemsOf(where: string, url: string, auth: StorageIamAuth): IamUrlProblem[] {
  const parsed = parseConnectionUrl(url);
  if (parsed === undefined) return [];
  const problems: IamUrlProblem[] = [];
  if (parsed.hasPassword)
    problems.push({
      code: "storage.iam-url-has-password",
      message: `${where}'s driver uses IAM auth (${auth.describes}), but its url embeds a password — remove the password from the url: IAM auth supplies a short-lived token`,
    });
  if (auth.requiresTls && disablesTls(parsed))
    problems.push({
      code: "storage.iam-tls-required",
      message: `${where}'s driver uses IAM auth (${auth.describes}) which requires TLS, but its url disables TLS — enable TLS with a checked certificate (sslmode=verify-full, remove ssl=false / ssl=0 / tls=false, or use rediss://)`,
    });
  return problems;
}

function storageEntriesOf(
  storage: AssembledStorage,
): readonly (readonly [string, StorageDriver])[] {
  const slots = [
    [StorageRole.Database, storage.database],
    [StorageRole.Cluster, storage.cluster],
    [StorageRole.Objects, storage.objects],
  ] as const;
  return slots.flatMap(([role, entry]) => {
    const driver = storageDriverOf(entry?.meta.driver);
    if (entry === undefined || driver?.role !== role) return [];
    return [[entry.cls.name, driver] as const];
  });
}

/**
 * Assembly rule check for literal connection URLs on IAM-authenticated storage drivers (#1619 AC5).
 * Never quotes the URL or password; ignores `allowInsecureIam` on public driver settings.
 */
export function iamStorageViolations(
  application: string,
  storage: AssembledStorage,
): RuleViolation[] {
  return storageEntriesOf(storage).flatMap(([name, driver]) => {
    const auth = storageIamAuthOf(driver.settings);
    const url = driver.settings.url;
    if (auth === undefined || typeof url !== "string") return [];
    return iamUrlProblemsOf(name, url, auth).map(({ code, message }) =>
      violation(code, message, [application]),
    );
  });
}

/**
 * Assembly rule check for `env(…)` connection URLs overridden by `configureEnv` in a profile (#1619 AC5).
 * Never reads `process.env`.
 */
export function iamStorageOverrideViolations(
  application: string,
  storage: AssembledStorage | undefined,
  overrides: readonly EnvOverrides<EnvContract>[],
): RuleViolation[] {
  if (
    storage === undefined ||
    // Stryker disable next-line ConditionalExpression: looping over empty overrides returns []
    overrides.length === 0
  )
    return [];
  const values = new Map<unknown, unknown>();
  for (const { contract, values: layer } of overrides)
    for (const [key, value] of Object.entries(layer)) values.set(Reflect.get(contract, key), value);
  return storageEntriesOf(storage).flatMap(([name, driver]) => {
    const auth = storageIamAuthOf(driver.settings);
    const ref = driver.settings.url;
    if (auth === undefined || typeof ref === "string" || !values.has(ref)) return [];
    const resolved = values.get(ref);
    if (typeof resolved !== "string") return [];
    return iamUrlProblemsOf(name, resolved, auth).map(({ code, message }) =>
      violation(code, message, [application]),
    );
  });
}

/**
 * Startup check on resolved storage settings (#1619 AC5): fails closed with `StoreError.SettingsInvalid`
 * when an IAM-authenticated driver resolves an `env(…)` / `secret(…)` URL with a password or disabled TLS.
 */
export function assertIamSettings(settings: ResolvedSettings, where: string): void {
  const auth = storageIamAuthOf(settings);
  if (auth === undefined) return;
  const raw = settings.url;
  const url =
    typeof raw === "string"
      ? raw
      : raw instanceof Secret && isResolvedSecret(raw)
        ? raw.reveal()
        : undefined;
  if (url === undefined) return;
  const problems = iamUrlProblemsOf(where, url, auth);
  if (problems.length === 0) return;
  throw StoreError.of(StoreErrorKind.SettingsInvalid, {
    message: problems.map(({ code, message }) => `[${code}] ${message}`).join("; "),
  });
}
