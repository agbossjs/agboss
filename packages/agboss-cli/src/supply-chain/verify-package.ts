import type { PackageProvenance } from "@agboss/core/internal";
import { claimsOf } from "./claims.js";
import { originOf, type FrameworkOrigin } from "./framework-provenance.js";
import type { LockedPackage } from "./lockfile-types.js";
import { BundleRejected, verifyBundle, type TrustedRootData } from "./sigstore-verify.js";

/**
 * One locked `@agboss/*` package against npm's attestations (#1485): the entry `packageProvenance` holds when
 * the package was built from the framework's own repository by its release workflow, or the one problem that
 * says why it was not. The only network it uses is the fetch it is given.
 */

/** One entry of `packageProvenance`. */
export type ProvenanceEntry = PackageProvenance["packages"][string];

/** What the registry answered for a package's attestations. */
export type Fetched =
  | { readonly kind: "found"; readonly body: unknown }
  | { readonly kind: "absent" }
  | { readonly kind: "failed"; readonly reason: string };

/** What the verification reaches the world through: nothing but these three, all of them handed in. */
export interface SupplyChainPorts {
  /** `GET <url>`: the registry's attestations for a package; a network error is `failed`, never a throw. */
  readonly fetchAttestations: (url: string) => Promise<Fetched>;
  /** The Sigstore trusted root (TUF); the verification checks every bundle against it. */
  readonly trustedRoot: () => Promise<TrustedRootData>;
  readonly now: () => Date;
}

/** The codes of the stage; each is printed as `[<code>]`. */
export type ProvenanceCode =
  | "supply-chain.provenance-missing"
  | "supply-chain.provenance-mismatch"
  | "supply-chain.unverified-local-package";

/** A package that is not verified. */
export interface ProvenanceFailure {
  readonly code: ProvenanceCode;
  readonly message: string;
}

/** The registry's default; `npm_config_registry` names another, as npm itself reads it. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

/** `<registry>/-/npm/v1/attestations/<name with / as %2F>@<version>`. */
export function attestationsUrl(registry: string, name: string, version: string): string {
  return `${registry.replace(/\/+$/u, "")}/-/npm/v1/attestations/${name.replace("/", "%2F")}@${encodeURIComponent(version)}`;
}

const SLSA = "https://slsa.dev/provenance/v1";

/** The bundles of a response that are SLSA provenance; undefined when the body is not a list of attestations. */
function bundlesOf(body: unknown): readonly unknown[] | undefined {
  const list = (body as { attestations?: unknown } | null)?.attestations;
  if (!Array.isArray(list)) return undefined;
  return (list as unknown[])
    .filter(
      (one): one is { bundle: unknown } =>
        (one as { predicateType?: unknown } | null)?.predicateType === SLSA,
    )
    .map((one) => one.bundle);
}

/** The failure of a name that is not the package's own: an `npm:` alias occupying the scope, or a framework package under another name. Tamper evidence, never overridable. */
const aliasFailure = (one: LockedPackage): ProvenanceFailure => ({
  code: "supply-chain.provenance-mismatch",
  message: `${one.name}: it is installed under another name or another package is installed under this one (an npm: alias), so the provenance of the name says nothing of what runs`,
});

const label = (one: LockedPackage): string => `${one.name}@${one.version}`;

/** The failure of a package the lockfile does not resolve from a registry (a workspace, a `file:` path, a git URL). */
const localFailure = (one: LockedPackage): ProvenanceFailure => ({
  code: "supply-chain.unverified-local-package",
  message: `${one.name}${one.version === "" ? "" : `@${one.version}`} is not a registry package (a workspace, a file: link or a URL): it has no npm provenance to verify`,
});

/** Verifies one bundle for the claimed package; the reason it is refused, or the entry. */
function entryOf(
  bundle: unknown,
  root: TrustedRootData,
  one: LockedPackage & { readonly integrity: string },
  origin: NonNullable<ReturnType<typeof originOf>>,
  now: Date,
): ProvenanceEntry | string {
  let verified;
  try {
    verified = verifyBundle(bundle, root);
  } catch (error) {
    if (error instanceof BundleRejected) return `a bundle does not verify (${error.reasonCode})`;
    throw error;
  }
  const claims = claimsOf(
    verified.statement,
    verified.identity,
    { ...one, origin },
    verified.certificate,
  );
  if (typeof claims === "string") return claims;
  return {
    version: one.version,
    integrity: one.integrity,
    developmentOnly: one.developmentOnly,
    status: "verified",
    repository: origin.repository,
    workflow: origin.workflow,
    commitHash: claims.commitHash,
    transparencyLogEntry: verified.logIndex,
    verifiedAt: now.toISOString(),
  };
}

const failure = (code: ProvenanceCode, one: LockedPackage, why: string): ProvenanceFailure => ({
  code,
  message: `${label(one)}: ${why}`,
});

/** What a package must have for the registry to be asked: its canonical origin and a sha512 to hold the attestation to; else why not. */
function readyOf(
  one: LockedPackage,
): { readonly origin: FrameworkOrigin; readonly integrity: string } | ProvenanceFailure {
  if (one.source === "local") return localFailure(one);
  if (one.source === "alias") return aliasFailure(one);
  const origin = originOf(one.name);
  if (origin === undefined)
    return failure(
      "supply-chain.provenance-missing",
      one,
      "no canonical repository is known for this package",
    );
  if (one.integrity === undefined)
    return failure(
      "supply-chain.provenance-mismatch",
      one,
      "the lockfile pins no sha512 integrity to hold the attestation to",
    );
  return { origin, integrity: one.integrity };
}

/** The bundles of what the registry answered, or the failure of an answer that holds none. */
function bundlesFrom(fetched: Fetched, one: LockedPackage): readonly unknown[] | ProvenanceFailure {
  if (fetched.kind === "absent")
    return failure("supply-chain.provenance-missing", one, "npm holds no attestation for it");
  if (fetched.kind === "failed")
    return failure(
      "supply-chain.provenance-missing",
      one,
      `its attestations could not be fetched (${fetched.reason})`,
    );
  const bundles = bundlesOf(fetched.body);
  return bundles === undefined || bundles.length === 0
    ? failure("supply-chain.provenance-missing", one, "npm holds no SLSA provenance for it")
    : bundles;
}

/** The entry of a registry package, or why it has none. `registry` is where its attestations are asked. */
export async function verifyPackage(
  one: LockedPackage,
  registry: string,
  ports: SupplyChainPorts,
): Promise<ProvenanceEntry | ProvenanceFailure> {
  const ready = readyOf(one);
  if ("code" in ready) return ready;
  const bundles = bundlesFrom(
    await ports.fetchAttestations(attestationsUrl(registry, one.name, one.version)),
    one,
  );
  if ("code" in bundles) return bundles;
  let root: TrustedRootData;
  try {
    root = await ports.trustedRoot();
  } catch {
    return failure(
      "supply-chain.provenance-missing",
      one,
      "the Sigstore trusted root could not be loaded",
    );
  }
  const reasons: string[] = [];
  for (const bundle of bundles) {
    const entry = entryOf(
      bundle,
      root,
      { ...one, integrity: ready.integrity },
      ready.origin,
      ports.now(),
    );
    if (typeof entry !== "string") return entry;
    reasons.push(entry);
  }
  // `bundlesFrom` holds at least one bundle, and each of them that is not an entry gave its reason
  return failure("supply-chain.provenance-mismatch", one, reasons.join("; "));
}

/** Whether `result` is a failure. */
export const isFailure = (
  result: ProvenanceEntry | ProvenanceFailure,
): result is ProvenanceFailure => "code" in result;
