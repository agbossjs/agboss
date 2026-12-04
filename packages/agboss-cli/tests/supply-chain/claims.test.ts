/**
 * #1485 — the claims a verified statement must make for the package it is offered for. The signature proves
 * who signed; these checks refuse a statement that is genuine and about something else. Each of the identity
 * checks is isolated here, with a statement the signature library would accept, because a certificate for
 * another identity cannot be forged offline.
 */
import { describe, expect, it } from "vitest";
import {
  claimsOf,
  hexOfIntegrity,
  subjectNameOf,
  type Claimed,
} from "../../src/supply-chain/claims.js";
import { copyOf, recorded, slsaBundle } from "./recorded.js";

const CORE = recorded.packages["@agboss/core"];
if (CORE === undefined) throw new Error("no recording");
const statement = JSON.parse(
  Buffer.from(
    (slsaBundle(CORE.attestations).dsseEnvelope as { payload: string }).payload,
    "base64",
  ).toString("utf8"),
) as Record<string, unknown>;

const SAN = "https://github.com/agbossjs/agboss/.github/workflows/release.yml@refs/tags/v0.1.1";
const claimed: Claimed = {
  name: "@agboss/core",
  version: "0.1.1",
  integrity: CORE.integrity,
  origin: {
    repository: "https://github.com/agbossjs/agboss",
    workflow: ".github/workflows/release.yml",
  },
};

type Loose = Record<string, any>;
const edited = (edit: (s: Loose) => void): Record<string, unknown> => {
  const copy = copyOf(statement) as Loose;
  edit(copy);
  return copy;
};

describe("the recorded statement", () => {
  it("holds every claim and names the commit", () => {
    expect(claimsOf(statement, SAN, claimed)).toEqual({
      commitHash: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
    });
  });

  it("the purl and the digest are derived from the name, the version and the integrity", () => {
    expect(subjectNameOf("@agboss/core", "0.1.1")).toBe("pkg:npm/%40agboss/core@0.1.1");
    expect(hexOfIntegrity(CORE.integrity)).toBe(
      "71ec0648747f74bd735276654bc5029eeedeb8f96168b5eb3330e6ff065086fc60c4283b458dbe3f691f9a62d00f2df31d1024eb04ce45ae4f31224661d31550",
    );
  });
});

describe("the identity of the signer", () => {
  it.each([
    [
      "another repository whose name begins with ours",
      "https://github.com/agbossjs/agboss-evil/.github/workflows/release.yml@refs/tags/v0.1.1",
    ],
    [
      "another owner",
      "https://github.com/evil/agboss/.github/workflows/release.yml@refs/tags/v0.1.1",
    ],
    [
      "another workflow of the repository",
      "https://github.com/agbossjs/agboss/.github/workflows/other.yml@refs/tags/v0.1.1",
    ],
    [
      "a workflow whose name continues ours",
      "https://github.com/agbossjs/agboss/.github/workflows/release.yml.evil@refs/tags/v0.1.1",
    ],
    [
      "another ref than the statement names",
      "https://github.com/agbossjs/agboss/.github/workflows/release.yml@refs/heads/main",
    ],
    ["no ref", "https://github.com/agbossjs/agboss/.github/workflows/release.yml"],
    ["a user's e-mail", "attacker@example.com"],
  ])("%s is not the release workflow", (_why, identity) => {
    expect(claimsOf(statement, identity, claimed)).toBe(
      "the signer is not the release workflow the statement names",
    );
  });
});

describe("the statement", () => {
  it("must be SLSA provenance v1 of an in-toto statement", () => {
    expect(
      claimsOf(
        edited((s) => (s._type = "x")),
        SAN,
        claimed,
      ),
    ).toBe("the statement is not SLSA provenance v1");
    expect(
      claimsOf(
        edited((s) => (s.predicateType = "https://slsa.dev/provenance/v0.2")),
        SAN,
        claimed,
      ),
    ).toBe("the statement is not SLSA provenance v1");
    expect(claimsOf(null, SAN, claimed)).toBe("the statement is not SLSA provenance v1");
  });

  it("must have exactly one subject", () => {
    expect(
      claimsOf(
        edited((s) => (s.subject = [])),
        SAN,
        claimed,
      ),
    ).toBe("the statement does not have exactly one subject");
    expect(
      claimsOf(
        edited((s) => {
          s.subject.push(s.subject[0]);
        }),
        SAN,
        claimed,
      ),
    ).toBe("the statement does not have exactly one subject");
    expect(
      claimsOf(
        edited((s) => (s.subject = "x")),
        SAN,
        claimed,
      ),
    ).toBe("the statement does not have exactly one subject");
  });

  it("is about this package at this version", () => {
    for (const other of [
      { ...claimed, version: "0.1.2" },
      { ...claimed, name: "@agboss/cli" },
    ])
      expect(claimsOf(statement, SAN, other)).toBe(
        "the statement is about another package or another version",
      );
  });

  it("is about these bytes", () => {
    expect(
      claimsOf(statement, SAN, {
        ...claimed,
        integrity: recorded.packages["@agboss/cli"]?.integrity ?? "",
      }),
    ).toBe("the statement is about other bytes than the lockfile pins");
    expect(
      claimsOf(
        edited((s) => delete s.subject[0].digest.sha512),
        SAN,
        claimed,
      ),
    ).toBe("the statement is about other bytes than the lockfile pins");
  });

  it("names this repository and this workflow", () => {
    const origin = claimed.origin;
    expect(
      claimsOf(statement, SAN, {
        ...claimed,
        origin: { ...origin, repository: "https://github.com/agbossjs/postgres" },
      }),
    ).toBe("the package was not built from https://github.com/agbossjs/postgres");
    expect(
      claimsOf(statement, SAN, {
        ...claimed,
        origin: { ...origin, workflow: ".github/workflows/release-langfuse.yml" },
      }),
    ).toBe("the package was not built by .github/workflows/release-langfuse.yml");
    expect(
      claimsOf(
        edited((s) => delete s.predicate.buildDefinition.externalParameters.workflow.ref),
        SAN,
        claimed,
      ),
    ).toBe("the statement names no ref of the workflow");
    expect(
      claimsOf(
        edited((s) => (s.predicate.buildDefinition.externalParameters.workflow.ref = "")),
        SAN,
        claimed,
      ),
    ).toBe("the statement names no ref of the workflow");
    expect(
      claimsOf(
        edited((s) => delete s.predicate),
        SAN,
        claimed,
      ),
    ).toBe("the statement names no ref of the workflow");
  });

  it("names a commit of this repository", () => {
    const none = "the statement names no commit of the repository";
    expect(
      claimsOf(
        edited((s) => (s.predicate.buildDefinition.resolvedDependencies = [])),
        SAN,
        claimed,
      ),
    ).toBe(none);
    expect(
      claimsOf(
        edited((s) => delete s.predicate.buildDefinition.resolvedDependencies),
        SAN,
        claimed,
      ),
    ).toBe(none);
    expect(
      claimsOf(
        edited(
          (s) => (s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = "abc"),
        ),
        SAN,
        claimed,
      ),
    ).toBe(none);
    expect(
      claimsOf(
        edited(
          (s) =>
            (s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = "A".repeat(40)),
        ),
        SAN,
        claimed,
      ),
    ).toBe(none);
    expect(
      claimsOf(
        edited(
          (s) =>
            (s.predicate.buildDefinition.resolvedDependencies[0].uri =
              "git+https://github.com/evil/agboss@refs/tags/v0.1.1"),
        ),
        SAN,
        claimed,
      ),
    ).toBe(none);
  });

  it("takes the commit of the dependency on the repository when others come first", () => {
    const more = edited((s) => {
      s.predicate.buildDefinition.resolvedDependencies.unshift({
        uri: "git+https://github.com/other/dep@refs/heads/main",
        digest: { gitCommit: "1".repeat(40) },
      });
    });
    expect(claimsOf(more, SAN, claimed)).toEqual({
      commitHash: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
    });
  });
});
