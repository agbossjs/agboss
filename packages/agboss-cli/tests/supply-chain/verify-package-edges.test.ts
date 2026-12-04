/**
 * #1485 — what a package that is not verified is told, word for word, and how the request and the response are
 * read. The message names the package and the reason, never a text of the registry or of a bundle; the code says
 * whether the evidence is missing (a registry or an override may answer it) or contradicts (tamper evidence, which
 * nothing excuses).
 */
import { describe, expect, it } from "vitest";
import {
  attestationsUrl,
  isFailure,
  verifyPackage,
} from "../../src/supply-chain/verify-package.js";
import { locked, ports, recordedRegistry, responseOf, slsaBundle, recorded } from "./recorded.js";

const REGISTRY = "https://registry.npmjs.org";

const failureOf = async (
  one: Parameters<typeof verifyPackage>[0],
  world: Parameters<typeof verifyPackage>[2] = recordedRegistry(),
  registry = REGISTRY,
) => {
  const result = await verifyPackage(one, registry, world);
  if (!isFailure(result)) throw new Error("expected a failure");
  return result;
};

describe("the request", () => {
  it("every trailing slash of the registry is dropped, one slash of the scope is encoded", () => {
    expect(attestationsUrl("https://r.example///", "@agboss/core", "0.1.1")).toBe(
      "https://r.example/-/npm/v1/attestations/@agboss%2Fcore@0.1.1",
    );
    expect(attestationsUrl("https://r.example", "@agboss/core", "0.1.1-rc.1+b")).toBe(
      "https://r.example/-/npm/v1/attestations/@agboss%2Fcore@0.1.1-rc.1%2Bb",
    );
  });
});

describe("the words of a refusal", () => {
  it("an alias is told it is installed under another name", async () => {
    expect(await failureOf(locked("@agboss/core", { source: "alias" }))).toEqual({
      code: "supply-chain.provenance-mismatch",
      message:
        "@agboss/core: it is installed under another name or another package is installed under this one (an npm: alias), so the provenance of the name says nothing of what runs",
    });
  });

  it("a local package is told it has no npm provenance, with its version when it has one", async () => {
    const tail =
      "is not a registry package (a workspace, a file: link or a URL): it has no npm provenance to verify";
    expect(await failureOf(locked("@agboss/core", { source: "local" }))).toEqual({
      code: "supply-chain.unverified-local-package",
      message: `@agboss/core@0.1.1 ${tail}`,
    });
    expect(await failureOf(locked("@agboss/core", { source: "local", version: "" }))).toEqual({
      code: "supply-chain.unverified-local-package",
      message: `@agboss/core ${tail}`,
    });
  });

  it("a package no table knows has no canonical repository", async () => {
    expect(await failureOf(locked("@agboss/core", { name: "@agboss/evil" }))).toEqual({
      code: "supply-chain.provenance-missing",
      message: "@agboss/evil@0.1.1: no canonical repository is known for this package",
    });
  });

  it("a lockfile that pins no sha512 holds the attestation to nothing", async () => {
    expect(await failureOf(locked("@agboss/core", { integrity: undefined }))).toEqual({
      code: "supply-chain.provenance-mismatch",
      message:
        "@agboss/core@0.1.1: the lockfile pins no sha512 integrity to hold the attestation to",
    });
  });

  it("an absent attestation, a failed fetch and an answer with no SLSA provenance each say so", async () => {
    expect(
      await failureOf(
        locked("@agboss/core"),
        ports(() => ({ kind: "absent" })),
      ),
    ).toEqual({
      code: "supply-chain.provenance-missing",
      message: "@agboss/core@0.1.1: npm holds no attestation for it",
    });
    expect(
      await failureOf(
        locked("@agboss/core"),
        ports(() => ({ kind: "failed", reason: "HTTP 503" })),
      ),
    ).toEqual({
      code: "supply-chain.provenance-missing",
      message: "@agboss/core@0.1.1: its attestations could not be fetched (HTTP 503)",
    });
    expect(
      await failureOf(
        locked("@agboss/core"),
        ports(() => ({ kind: "found", body: { attestations: [] } })),
      ),
    ).toEqual({
      code: "supply-chain.provenance-missing",
      message: "@agboss/core@0.1.1: npm holds no SLSA provenance for it",
    });
  });

  it("a root that cannot be loaded is told so", async () => {
    const down = ports(() => ({ kind: "found", body: { attestations: [] } }), {
      trustedRoot: () => Promise.reject(new Error("offline")),
    });
    expect((await failureOf(locked("@agboss/core"), down)).message).toBe(
      "@agboss/core@0.1.1: npm holds no SLSA provenance for it",
    );
  });

  it("a bundle that does not verify is told by the library's code", async () => {
    const core = recorded.packages["@agboss/core"];
    if (core === undefined) throw new Error("no recording");
    const result = await failureOf(
      locked("@agboss/core"),
      ports(() => responseOf({ mediaType: "nonsense" })),
    );
    expect(result).toEqual({
      code: "supply-chain.provenance-mismatch",
      message: "@agboss/core@0.1.1: a bundle does not verify (BUNDLE_INVALID)",
    });
    expect(slsaBundle(core.attestations)).toBeDefined();
  });
});

describe("what a response is made of", () => {
  it("an attestation that is null or of another shape is passed over, not a crash", async () => {
    const core = recorded.packages["@agboss/core"];
    if (core === undefined) throw new Error("no recording");
    const world = ports(() => ({
      kind: "found",
      body: {
        attestations: [
          null,
          5,
          { predicateType: 5, bundle: {} },
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: slsaBundle(core.attestations),
          },
        ],
      },
    }));
    expect(isFailure(await verifyPackage(locked("@agboss/core"), REGISTRY, world))).toBe(false);
  });

  it("the first bundle that verifies is the entry; when none does, every reason is told", async () => {
    const core = recorded.packages["@agboss/core"];
    if (core === undefined) throw new Error("no recording");
    const good = slsaBundle(core.attestations);
    const slsa = "https://slsa.dev/provenance/v1";
    const failed = await failureOf(
      locked("@agboss/core"),
      ports(() => ({
        kind: "found",
        body: {
          attestations: [
            { predicateType: slsa, bundle: { mediaType: "nonsense" } },
            { predicateType: slsa, bundle: "text" },
          ],
        },
      })),
    );
    expect(failed.message).toBe(
      "@agboss/core@0.1.1: a bundle does not verify (BUNDLE_INVALID); a bundle does not verify (BUNDLE_INVALID)",
    );
    const entry = await verifyPackage(
      locked("@agboss/core"),
      REGISTRY,
      ports(() => ({
        kind: "found",
        body: {
          attestations: [
            { predicateType: slsa, bundle: { mediaType: "nonsense" } },
            { predicateType: slsa, bundle: good },
          ],
        },
      })),
    );
    expect(isFailure(entry)).toBe(false);
  });
});
