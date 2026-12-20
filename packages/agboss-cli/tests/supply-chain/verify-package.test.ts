/**
 * #1485 — one locked `@agboss/*` package against npm's Sigstore attestations, offline: the recorded responses of
 * the real 0.1.1 releases and the Sigstore trusted root, replayed through the injected ports. The attacks are on
 * the evidence — a tampered tarball, a tampered bundle, a bundle genuine for another package, another version,
 * another repository or another workflow — and each is refused with exit-7's own codes.
 */
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { describe, expect, it } from "vitest";
import { originOf } from "../../src/supply-chain/framework-provenance.js";
import {
  attestationsUrl,
  isFailure,
  verifyPackage,
  type ProvenanceEntry,
  type ProvenanceFailure,
} from "../../src/supply-chain/verify-package.js";
import {
  copyOf,
  locked,
  NOW,
  ports,
  recorded,
  recordedRegistry,
  responseOf,
  slsaBundle,
  trustedRoot,
  withStatement,
} from "./recorded.js";

const REGISTRY = "https://registry.npmjs.org";

const failureOf = (result: ProvenanceEntry | ProvenanceFailure): ProvenanceFailure => {
  if (!isFailure(result)) throw new Error("expected a failure, got an entry");
  return result;
};

const pkg = (name: string) => {
  const one = recorded.packages[name];
  if (one === undefined) throw new Error(`no recording of ${name}`);
  return one;
};
const bundleOf = (name: string) => slsaBundle(pkg(name).attestations);

describe("a genuine release verifies", () => {
  it.each(Object.keys(recorded.packages))(
    "%s@0.1.1 is built from its own repository's release workflow",
    async (name) => {
      const entry = await verifyPackage(locked(name), REGISTRY, recordedRegistry());
      expect(isFailure(entry)).toBe(false);
      const origin = originOf(name);
      if (origin === undefined) throw new Error(`no origin of ${name}`);
      expect(entry).toMatchObject({
        version: "0.1.1",
        integrity: pkg(name).integrity,
        developmentOnly: false,
        status: "verified",
        repository: origin.repository,
        workflow: origin.workflow,
        verifiedAt: NOW.toISOString(),
      });
      expect((entry as ProvenanceEntry).commitHash).toMatch(/^[0-9a-f]{40}$/u);
      expect((entry as ProvenanceEntry).transparencyLogEntry).toMatch(/^\d+$/u);
    },
  );

  it("the request is npm's endpoint with the scope's slash encoded", async () => {
    const world = recordedRegistry();
    await verifyPackage(locked("@agboss/core"), REGISTRY, world);
    expect(world.urls).toEqual([
      "https://registry.npmjs.org/-/npm/v1/attestations/@agboss%2Fcore@0.1.1",
    ]);
    expect(attestationsUrl("https://mirror.example/npm/", "@agboss/redis", "0.1.2")).toBe(
      "https://mirror.example/npm/-/npm/v1/attestations/@agboss%2Fredis@0.1.2",
    );
  });

  it("developmentOnly is carried from the lockfile", async () => {
    const entry = await verifyPackage(
      locked("@agboss/cli", { developmentOnly: true }),
      REGISTRY,
      recordedRegistry(),
    );
    expect(entry).toMatchObject({ developmentOnly: true });
  });

  it("an extra attestation (npm's own publish record, or junk) beside the provenance does not matter", async () => {
    const real = pkg("@agboss/core").attestations;
    const world = ports(() => ({
      kind: "found",
      body: {
        attestations: [
          { predicateType: "https://slsa.dev/provenance/v1", bundle: { junk: 1 } },
          ...copyOf(real).attestations,
        ],
      },
    }));
    expect(isFailure(await verifyPackage(locked("@agboss/core"), REGISTRY, world))).toBe(false);
  });
});

describe("a tampered tarball is refused", () => {
  it("the lockfile's integrity is not the attested bytes", async () => {
    const other = pkg("@agboss/cli").integrity;
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core", { integrity: other }),
        REGISTRY,
        recordedRegistry(),
      ),
    );
    expect(failure).toMatchObject({ code: "supply-chain.provenance-mismatch" });
    expect(failure.message).toContain("other bytes than the lockfile pins");
  });

  it("a lockfile that pins no sha512 holds the attestation to nothing", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core", { integrity: undefined }),
        REGISTRY,
        recordedRegistry(),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });
});

describe("a replayed bundle is refused", () => {
  const offered = (_name: string, bundle: unknown) => ports(() => responseOf(bundle));

  it("another version: the 0.1.1 bundle for 0.1.2, even with the 0.1.1 bytes", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core", { version: "0.1.2" }),
        REGISTRY,
        offered("core", bundleOf("@agboss/core")),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(failure.message).toContain("another package or another version");
  });

  it("another package of the same repository and workflow: the CLI's bundle for the core", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        offered("core", bundleOf("@agboss/cli")),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("another workflow: the langfuse release's bundle for the core", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        offered("core", bundleOf("@agboss/langfuse")),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("another repository: the postgres release's bundle for the core", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        offered("core", bundleOf("@agboss/postgres")),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("a genuine bundle of another project (sigstore's own, Fulcio-signed) offered as a framework package", async () => {
    const foreign = recorded.foreign.sigstore;
    if (foreign === undefined) throw new Error("no foreign recording");
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core", { integrity: foreign.integrity }),
        REGISTRY,
        offered("core", slsaBundle(foreign.attestations)),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("the table decides: a package expected from another repository does not accept this one's release", async () => {
    // the postgres package's own genuine bundle, offered under the name of the core's: names, subject and repository all differ
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/postgres", { integrity: pkg("@agboss/postgres").integrity }),
        REGISTRY,
        offered("postgres", bundleOf("@agboss/redis")),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });
});

describe("a tampered bundle is refused by the signature, the certificate or the log", () => {
  const attempt = async (bundle: unknown, name = "@agboss/core") =>
    failureOf(
      await verifyPackage(
        locked(name),
        REGISTRY,
        ports(() => responseOf(bundle)),
      ),
    );

  it("the statement edited after signing: the log entry and the signature no longer cover it", async () => {
    const edited = withStatement(bundleOf("@agboss/core"), (statement) => {
      const [subject] = statement.subject as { digest: { sha512: string } }[];
      if (subject !== undefined) subject.digest.sha512 = "00".repeat(64);
    });
    const failure = await attempt(edited);
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(failure.message).toContain("TLOG_BODY_ERROR");
  });

  it("the commit edited after signing", async () => {
    const edited = withStatement(bundleOf("@agboss/core"), (statement) => {
      const predicate = statement.predicate as {
        buildDefinition: { resolvedDependencies: { digest: { gitCommit: string } }[] };
      };
      for (const dependency of predicate.buildDefinition.resolvedDependencies)
        dependency.digest.gitCommit = "0".repeat(40);
    });
    expect((await attempt(edited)).message).toContain("TLOG_BODY_ERROR");
  });

  it("the repository edited after signing, to the one the table expects, is still not what Rekor logged", async () => {
    const edited = withStatement(bundleOf("@agboss/postgres"), (statement) => {
      for (const subject of statement.subject as { name: string }[])
        subject.name = "pkg:npm/%40agboss/core@0.1.1";
    });
    expect((await attempt(edited)).message).toContain("TLOG_BODY_ERROR");
  });

  it("a bundle with no transparency log entry is not included in Rekor", async () => {
    const bundle = copyOf(bundleOf("@agboss/core"));
    (bundle.verificationMaterial as { tlogEntries: unknown[] }).tlogEntries = [];
    expect((await attempt(bundle)).code).toBe("supply-chain.provenance-mismatch");
  });

  it("a certificate swapped for another package's: it does not match the log entry", async () => {
    const bundle = copyOf(bundleOf("@agboss/core"));
    (bundle.verificationMaterial as { certificate: unknown }).certificate = (
      bundleOf("@agboss/cli").verificationMaterial as { certificate: unknown }
    ).certificate;
    expect((await attempt(bundle)).message).toContain("CERTIFICATE_ERROR");
  });

  it("an unreadable bundle", async () => {
    expect((await attempt({ mediaType: "nonsense" })).message).toContain("BUNDLE_INVALID");
    expect((await attempt("text")).code).toBe("supply-chain.provenance-mismatch");
  });

  it("a trusted root that holds no authority of the certificate's: the chain is not trusted", async () => {
    const empty = ports(() => responseOf(bundleOf("@agboss/core")), {
      trustedRoot: () => Promise.resolve({ ...trustedRoot(), certificateAuthorities: [] }),
    });
    const failure = failureOf(await verifyPackage(locked("@agboss/core"), REGISTRY, empty));
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("the entry's time moved off the certificate's ten minutes: the certificate was not valid then, and the log's promise no longer covers it", async () => {
    for (const shift of [86_400, -86_400]) {
      const bundle = copyOf(bundleOf("@agboss/core"));
      const [entry] = (bundle.verificationMaterial as { tlogEntries: { integratedTime: string }[] })
        .tlogEntries;
      if (entry === undefined) throw new Error("no recorded log entry");
      entry.integratedTime = String(Number(entry.integratedTime) + shift);
      const failure = await attempt(bundle);
      expect(failure.code).toBe("supply-chain.provenance-mismatch");
      expect(failure.message).toMatch(/\((?:TLOG_|CERTIFICATE_)[A-Z_]+\)/u);
    }
  });

  /** The recorded trusted root with `edit` applied to a copy of its JSON. */
  const rootWith = (
    edit: (root: {
      certificateAuthorities: { validFor: { start?: string; end?: string } }[];
      tlogs: { publicKey: { validFor: { start?: string; end?: string } } }[];
    }) => void,
  ) => {
    const json = copyOf(recorded.trustedRoot) as Parameters<typeof edit>[0];
    edit(json);
    return ports(() => responseOf(bundleOf("@agboss/core")), {
      trustedRoot: () => Promise.resolve(TrustedRoot.fromJSON(json)),
    });
  };
  const refusedUnder = async (root: ReturnType<typeof rootWith>) =>
    failureOf(await verifyPackage(locked("@agboss/core"), REGISTRY, root));

  it("a Fulcio authority that expired before the release was signed is not trusted for it", async () => {
    const failure = await refusedUnder(
      rootWith((root) => {
        for (const authority of root.certificateAuthorities)
          authority.validFor.end = "2026-01-01T00:00:00.000Z";
      }),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(failure.message).toContain("CERTIFICATE_ERROR");
  });

  it("a Fulcio authority that becomes valid only after the release was signed is not trusted for it", async () => {
    const failure = await refusedUnder(
      rootWith((root) => {
        for (const authority of root.certificateAuthorities)
          authority.validFor.start = "2027-01-01T00:00:00.000Z";
      }),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(failure.message).toContain("CERTIFICATE_ERROR");
  });

  it("a Rekor key that expired before the entry was logged vouches for no entry", async () => {
    const failure = await refusedUnder(
      rootWith((root) => {
        for (const log of root.tlogs) log.publicKey.validFor.end = "2026-01-01T00:00:00.000Z";
      }),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(failure.message).toMatch(/\(TLOG_[A-Z_]+\)/u);
  });

  it("a root with no Rekor key: no entry can be shown to be in the log", async () => {
    const failure = await refusedUnder(
      rootWith((root) => {
        root.tlogs = [];
      }),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
  });

  it("the same release under the untouched root still verifies (the edits above are what is refused)", async () => {
    const entry = await verifyPackage(
      locked("@agboss/core"),
      REGISTRY,
      rootWith(() => undefined),
    );
    expect(isFailure(entry)).toBe(false);
  });

  it("a root that cannot be loaded is a failure, not a pass", async () => {
    const down = ports(() => responseOf(bundleOf("@agboss/core")), {
      trustedRoot: () => Promise.reject(new Error("offline")),
    });
    const failure = failureOf(await verifyPackage(locked("@agboss/core"), REGISTRY, down));
    expect(failure).toMatchObject({ code: "supply-chain.provenance-missing" });
    expect(failure.message).toContain("trusted root could not be loaded");
  });
});

describe("what is not there is refused", () => {
  const withAnswer = (answer: Parameters<typeof ports>[0]) => ports(answer);

  it("npm answers 404", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        withAnswer(() => ({ kind: "absent" })),
      ),
    );
    expect(failure).toMatchObject({ code: "supply-chain.provenance-missing" });
    expect(failure.message).toContain("@agboss/core@0.1.1");
  });

  it("the registry cannot be reached", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        withAnswer(() => ({ kind: "failed", reason: "HTTP 503" })),
      ),
    );
    expect(failure).toMatchObject({ code: "supply-chain.provenance-missing" });
    expect(failure.message).toContain("HTTP 503");
  });

  it.each([
    [null],
    [{}],
    [{ attestations: "no" }],
    [{ attestations: [] }],
    [
      {
        attestations: [
          {
            predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
            bundle: {},
          },
        ],
      },
    ],
  ])("a body with no SLSA provenance: %j", async (body) => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core"),
        REGISTRY,
        withAnswer(() => ({ kind: "found", body })),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-missing");
  });

  it("a package of the scope the table does not know", async () => {
    const failure = failureOf(
      await verifyPackage(
        locked("@agboss/core", { name: "@agboss/evil" }),
        REGISTRY,
        recordedRegistry(),
      ),
    );
    expect(failure.code).toBe("supply-chain.provenance-missing");
  });

  it("a name of the Object prototype is no package of the table", async () => {
    for (const name of ["@agboss/constructor", "toString", "__proto__"])
      expect(
        failureOf(
          await verifyPackage(locked("@agboss/core", { name }), REGISTRY, recordedRegistry()),
        ).code,
      ).toBe("supply-chain.provenance-missing");
  });

  it("an alias is a mismatch, never fetched", async () => {
    const world = recordedRegistry();
    const failure = failureOf(
      await verifyPackage(locked("@agboss/core", { source: "alias" }), REGISTRY, world),
    );
    expect(failure.code).toBe("supply-chain.provenance-mismatch");
    expect(world.urls).toEqual([]);
  });

  it("a workspace or file: package has no registry provenance at all", async () => {
    const world = recordedRegistry();
    const failure = failureOf(
      await verifyPackage(locked("@agboss/core", { source: "local" }), REGISTRY, world),
    );
    expect(failure.code).toBe("supply-chain.unverified-local-package");
    expect(world.urls).toEqual([]);
  });
});
