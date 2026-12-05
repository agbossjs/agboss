import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import type { LockedPackage } from "../../src/supply-chain/lockfile-types.js";
import {
  attestationsUrl,
  DEFAULT_REGISTRY,
  type Fetched,
  type SupplyChainPorts,
} from "../../src/supply-chain/verify-package.js";

/**
 * The recorded world of the supply-chain tests (#1485): the real npm attestation responses of the published
 * 0.1.1 packages and the Sigstore public-good trusted root, recorded once (`recorded-0.1.1.json`) and replayed
 * here, so no test reaches the network.
 */

interface Recorded {
  readonly trustedRoot: unknown;
  readonly packages: Readonly<
    Record<string, { version: string; integrity: string; attestations: Attestations }>
  >;
  readonly foreign: Readonly<
    Record<string, { version: string; integrity: string; attestations: Attestations }>
  >;
}

/** An attestations response: a list of `{ predicateType, bundle }`. */
export interface Attestations {
  attestations: { predicateType: string; bundle: Record<string, unknown> }[];
}

export const recorded = JSON.parse(
  readFileSync(new URL("../fixtures/supply-chain/recorded-0.1.1.json", import.meta.url), "utf8"),
) as Recorded;

/** The instant the tests run at: after every recorded signing. */
export const NOW = new Date("2026-12-04T12:00:00.000Z");

export const trustedRoot = (): ReturnType<typeof TrustedRoot.fromJSON> =>
  TrustedRoot.fromJSON(recorded.trustedRoot);

/** A deep copy: a test that tampers with a bundle never touches the recording. */
export const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The recorded package, as the lockfile resolves it from the registry. */
export function locked(name: string, over: Partial<LockedPackage> = {}): LockedPackage {
  const one = recorded.packages[name];
  if (one === undefined) throw new Error(`no recording of ${name}`);
  return {
    name,
    version: one.version,
    integrity: one.integrity,
    source: "registry",
    developmentOnly: false,
    ...over,
  };
}

/** What a registry answers for each URL: the recorded response of the package, or whatever a test says. */
export function ports(
  answer: (url: string) => Fetched,
  over: Partial<SupplyChainPorts> = {},
): SupplyChainPorts & { readonly urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetchAttestations: (url) => {
      urls.push(url);
      return Promise.resolve(answer(url));
    },
    trustedRoot: () => Promise.resolve(trustedRoot()),
    now: () => NOW,
    ...over,
  };
}

/** The registry as it was: every recorded package at its URL; anything else is absent. */
export function recordedRegistry(): SupplyChainPorts & { readonly urls: string[] } {
  const table = new Map<string, Attestations>(
    Object.entries(recorded.packages).map(([name, one]) => [
      attestationsUrl(DEFAULT_REGISTRY, name, one.version),
      one.attestations,
    ]),
  );
  return ports((url) => {
    const found = table.get(url);
    return found === undefined ? { kind: "absent" } : { kind: "found", body: found };
  });
}

/** The SLSA bundle of a response. */
export function slsaBundle(attestations: Attestations): Record<string, unknown> {
  const one = attestations.attestations.find(
    (a) => a.predicateType === "https://slsa.dev/provenance/v1",
  );
  if (one === undefined) throw new Error("no SLSA attestation recorded");
  return one.bundle;
}

/** A response of one SLSA attestation with `bundle`. */
export const responseOf = (bundle: unknown): Fetched => ({
  kind: "found",
  body: { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle }] },
});

/** The statement of a bundle, edited and put back with the payload re-encoded (the signature no longer covers it). */
export function withStatement(
  bundle: Record<string, unknown>,
  edit: (statement: Record<string, unknown>) => void,
): Record<string, unknown> {
  const copy = copyOf(bundle);
  const envelope = copy.dsseEnvelope as { payload: string };
  const statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")) as Record<
    string,
    unknown
  >;
  edit(statement);
  envelope.payload = Buffer.from(JSON.stringify(statement)).toString("base64");
  return copy;
}

/** A lockfile (package-lock.json v3) at `root` that resolves these recorded packages from the registry. */
export function writeRecordedLockfile(
  root: string,
  names: readonly string[] = ["@agboss/core"],
  over: Record<string, Record<string, unknown>> = {},
): void {
  const packages: Record<string, unknown> = {};
  for (const name of names) {
    const one = recorded.packages[name];
    if (one === undefined) throw new Error(`no recording of ${name}`);
    packages[`node_modules/${name}`] = {
      version: one.version,
      resolved: `https://registry.npmjs.org/${name}/-/${name.split("/")[1] ?? ""}-${one.version}.tgz`,
      integrity: one.integrity,
      ...over[name],
    };
  }
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
}

/**
 * An installed copy of a recorded package at `<root>/node_modules/<name>`, as npm leaves it: its package.json and
 * its record in `node_modules/.package-lock.json`, which the options can bend (a version, the bytes, none).
 */
export function installRecorded(
  root: string,
  name: string,
  options: { version?: string; integrity?: string | null; record?: boolean } = {},
): void {
  const one = recorded.packages[name];
  if (one === undefined) throw new Error(`no recording of ${name}`);
  const modules = join(root, "node_modules");
  mkdirSync(join(modules, name), { recursive: true });
  writeFileSync(
    join(modules, name, "package.json"),
    JSON.stringify({ name, version: options.version ?? one.version }),
  );
  if (options.record === false) return;
  const file = join(modules, ".package-lock.json");
  let packages: Record<string, unknown> = {};
  try {
    packages = (JSON.parse(readFileSync(file, "utf8")) as { packages: Record<string, unknown> })
      .packages;
  } catch {
    // the first copy: no record yet
  }
  const integrity =
    options.integrity === undefined ? one.integrity : (options.integrity ?? undefined);
  packages[`node_modules/${name}`] = {
    version: options.version ?? one.version,
    ...(integrity === undefined ? { link: true } : { integrity }),
  };
  writeFileSync(file, JSON.stringify({ lockfileVersion: 3, packages }));
}
