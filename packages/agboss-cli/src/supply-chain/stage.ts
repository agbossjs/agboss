import type { PackageProvenance } from "@agboss/core/internal";
import { installedProblems, installedVersionOf } from "./installed-check.js";
import { originOf } from "./framework-provenance.js";
import { readLockfile } from "./lockfile.js";
import type { LockedPackage } from "./lockfile-types.js";
import {
  DEFAULT_REGISTRY,
  isFailure,
  localFailure,
  verifyPackage,
  aliasFailure,
  type ProvenanceEntry,
  type ProvenanceFailure,
  type SupplyChainPorts,
} from "./verify-package.js";

/**
 * The `supply-chain` stage of `gate run` (#1485): every `@agboss/*` package the project's lockfile resolves is
 * verified against npm's Sigstore attestations — or covered by a signed, unexpired entry of
 * `supplyChain.allowUnverifiedPackages` — and what was found is the `packageProvenance` the build seals. Anything
 * else is a problem, and a problem stops the gate before a test, an eval or a build runs: fail closed.
 */

/** One signed exception of the policy. */
export interface AllowedPackage {
  readonly packageName: string;
  readonly reason: string;
  readonly expiresAt?: string | undefined;
}

/** What the stage found. */
export interface SupplyChainResult {
  /** Every package of the scope the lockfile resolves, verified or overridden; sealed into the manifest. */
  readonly provenance: PackageProvenance;
  /** Why the gate stops; empty when every package is accounted for. */
  readonly problems: readonly ProvenanceFailure[];
}

/** What the stage reads of its surroundings. */
export interface SupplyChainInput {
  readonly root: string;
  readonly allowed: readonly AllowedPackage[];
  readonly registry: string | undefined;
  readonly ports: SupplyChainPorts;
}

const missing = (message: string): ProvenanceFailure => ({
  code: "supply-chain.provenance-missing",
  message,
});

/** The override for `name`, when one is in force at `now`; an expired one is named, not applied. */
function overrideFor(
  allowed: readonly AllowedPackage[],
  name: string,
  now: Date,
): { readonly live?: AllowedPackage; readonly expired: boolean } {
  const named = allowed.filter((one) => one.packageName === name);
  const live = named.find(
    (one) => one.expiresAt === undefined || Date.parse(one.expiresAt) > now.getTime(),
  );
  return live === undefined ? { expired: named.length > 0 } : { live, expired: false };
}

/** The entry of a package that runs on a signed override: what is known of it, and that nothing was verified. */
function overriddenEntry(
  one: LockedPackage,
  reason: string,
  now: Date,
  installed: string | undefined,
): ProvenanceEntry {
  const origin = originOf(one.name);
  return {
    // a workspace or file: package has no version in the lockfile: start compares the installed one with this
    version: one.version === "" ? (installed ?? "unresolved") : one.version,
    integrity: one.integrity ?? "none",
    developmentOnly: one.developmentOnly,
    status: "overridden",
    repository: origin?.repository ?? "none",
    workflow: origin?.workflow ?? "none",
    commitHash: "none",
    transparencyLogEntry: "none",
    verifiedAt: now.toISOString(),
    overrideReason: reason,
  };
}

/** A package the lockfile holds at more than one version cannot be sealed under one name: refused. */
function ambiguous(packages: readonly LockedPackage[]): ProvenanceFailure[] {
  const versions = new Map<string, Set<string>>();
  for (const one of packages.filter((each) => each.source === "registry"))
    versions.set(one.name, (versions.get(one.name) ?? new Set()).add(one.version));
  return [...versions]
    .filter(([, set]) => set.size > 1)
    .map(([name]) => ({
      code: "supply-chain.provenance-mismatch" as const,
      message: `${name} is locked at more than one version: the build can be attested with one`,
    }));
}

/** One package: verified, overridden by a live exception, or the failure. */
async function accountFor(
  one: LockedPackage,
  input: SupplyChainInput,
  lockFile: string,
): Promise<ProvenanceEntry | ProvenanceFailure> {
  const now = input.ports.now();
  const result =
    one.source === "local"
      ? localFailure(one)
      : one.source === "alias"
        ? aliasFailure(one)
        : await verifyPackage(one, input.registry ?? DEFAULT_REGISTRY, input.ports);
  if (!isFailure(result)) return result;
  // positive evidence of tampering (the bundle verifies for something else, the bytes differ, an alias) is never excused
  if (result.code === "supply-chain.provenance-mismatch") return result;
  const override = overrideFor(input.allowed, one.name, now);
  if (override.live !== undefined)
    return overriddenEntry(
      one,
      override.live.reason,
      now,
      installedVersionOf(input.root, lockFile, one.name),
    );
  return override.expired
    ? { ...result, message: `${result.message} (its signed override has expired)` }
    : result;
}

/** Runs the stage over the lockfile of the project at `input.root`. */
export async function supplyChainOf(input: SupplyChainInput): Promise<SupplyChainResult> {
  const none = (problem: ProvenanceFailure): SupplyChainResult => ({
    provenance: { packages: {} },
    problems: [problem],
  });
  const lock = readLockfile(input.root);
  if (lock.kind === "none")
    return none(missing("the project has no lockfile to verify the framework's packages from"));
  if (lock.kind === "unsupported")
    return none(missing(`the lockfile cannot be verified: ${lock.reason}`));
  if (lock.packages.length === 0)
    return none(
      missing(
        "the lockfile resolves no @agboss/* package (@agboss/core is a dependency of every application)",
      ),
    );
  const conflicts = ambiguous(lock.packages);
  if (conflicts.length > 0) return { provenance: { packages: {} }, problems: conflicts };
  const results = await Promise.all(
    lock.packages.map(async (one) => [one.name, await accountFor(one, input, lock.file)] as const),
  );
  const entries: [string, ProvenanceEntry][] = [];
  const problems: ProvenanceFailure[] = [];
  for (const [name, result] of results) {
    if (isFailure(result)) problems.push(result);
    else entries.push([name, result]);
  }
  entries.sort(([left], [right]) => (left < right ? -1 : 1));
  problems.push(...installedProblems(input.root, lock.file, new Map(entries)));
  return { provenance: { packages: Object.fromEntries(entries) }, problems };
}
