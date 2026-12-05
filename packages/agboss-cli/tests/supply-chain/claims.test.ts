/**
 * #1485 — the claims a verified statement must make for the package it is offered for. The signature proves
 * who signed; these checks refuse a statement that is genuine and about something else. Each of the identity
 * checks is isolated here, with a statement the signature library would accept, because a certificate for
 * another identity cannot be forged offline.
 */
import { describe, expect, it } from "vitest";
import {
  claimsOf as claimsWith,
  hexOfIntegrity,
  subjectNameOf,
  type Claimed,
} from "../../src/supply-chain/claims.js";
import type { CertificateFacts } from "../../src/supply-chain/sigstore-verify.js";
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
    ref: /^refs\/tags\/v\d+\.\d+\.\d+$/u,
  },
};

const FACTS: CertificateFacts = {
  runner: "github-hosted",
  trigger: "push",
  repository: "https://github.com/agbossjs/agboss",
  digest: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
  ref: "refs/tags/v0.1.1",
};
const claimsOf = (
  statement: unknown,
  identity: string,
  claim: Claimed,
  facts: CertificateFacts = FACTS,
): ReturnType<typeof claimsWith> => claimsWith(statement, identity, claim, facts);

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

describe("where and how the release was built", () => {
  const withRef = (ref: string): [Record<string, unknown>, string] => [
    edited((s) => {
      s.predicate.buildDefinition.externalParameters.workflow.ref = ref;
    }),
    `https://github.com/agbossjs/agboss/.github/workflows/release.yml@${ref}`,
  ];
  const NOT_A_TAG = "the package was not built from a release tag of its repository";

  it.each([
    "refs/heads/main",
    "refs/heads/v0.1.1",
    "refs/pull/1/merge",
    "refs/tags/langfuse-v0.1.1",
    "refs/tags/v1",
    "refs/tags/v0.1.1/evil",
    "refs/tags/vX.1.1",
  ])("%s is no release of this package, even where the certificate says the same", (ref) => {
    const [statement, san] = withRef(ref);
    expect(claimsOf(statement, san, claimed, { ...FACTS, ref })).toBe(NOT_A_TAG);
  });

  it("a version tag is", () => {
    const [statement, san] = withRef("refs/tags/v0.2.0");
    expect(claimsOf(statement, san, claimed, { ...FACTS, ref: "refs/tags/v0.2.0" })).toEqual({
      commitHash: "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe",
    });
  });

  it("the runner, the trigger, the repository, the commit and the ref are the certificate's, not the statement's", () => {
    const cases: [Partial<CertificateFacts>, string][] = [
      [
        { runner: "self-hosted" },
        "the certificate does not say the package was built on a GitHub-hosted runner",
      ],
      [
        { runner: undefined },
        "the certificate does not say the package was built on a GitHub-hosted runner",
      ],
      [
        { trigger: "pull_request_target" },
        "the certificate does not say a push, a release or a dispatch started the build",
      ],
      [
        { trigger: undefined },
        "the certificate does not say a push, a release or a dispatch started the build",
      ],
      [
        { repository: "https://github.com/evil/agboss" },
        "the certificate names another source repository",
      ],
      [{ repository: undefined }, "the certificate names another source repository"],
      [
        { ref: "refs/heads/main" },
        "the certificate does not name the release tag the statement does",
      ],
      [
        { ref: "refs/tags/v0.1.2" },
        "the certificate does not name the release tag the statement does",
      ],
      [{ ref: undefined }, "the certificate does not name the release tag the statement does"],
      [{ digest: "1".repeat(40) }, "the certificate names another commit than the statement"],
      [{ digest: undefined }, "the certificate names another commit than the statement"],
    ];
    for (const [over, message] of cases)
      expect(claimsOf(statement, SAN, claimed, { ...FACTS, ...over }), JSON.stringify(over)).toBe(
        message,
      );
  });

  it("a statement that says a hosted runner and a push does not stand in for the certificate", () => {
    const lying = edited((s) => {
      s.predicate.runDetails.builder.id = "https://github.com/actions/runner/github-hosted";
      s.predicate.buildDefinition.internalParameters.github.event_name = "push";
    });
    expect(claimsOf(lying, SAN, claimed, { ...FACTS, runner: "self-hosted" })).toBe(
      "the certificate does not say the package was built on a GitHub-hosted runner",
    );
  });

  it("push, release and workflow_dispatch are triggers of a release", () => {
    for (const trigger of ["push", "release", "workflow_dispatch"])
      expect(claimsOf(statement, SAN, claimed, { ...FACTS, trigger })).toMatchObject({
        commitHash: expect.any(String),
      });
  });

  it("each package of the table names its own tag: the core's v, the stores' <name>-v", async () => {
    const { originOf } = await import("../../src/supply-chain/framework-provenance.js");
    expect(originOf("@agboss/core")?.ref.test("refs/tags/v0.1.1")).toBe(true);
    expect(originOf("@agboss/core")?.ref.test("refs/tags/postgres-v0.1.1")).toBe(false);
    expect(originOf("@agboss/postgres")?.ref.test("refs/tags/postgres-v0.1.1")).toBe(true);
    expect(originOf("@agboss/postgres")?.ref.test("refs/tags/v0.1.1")).toBe(false);
    expect(originOf("@agboss/langfuse")?.ref.test("refs/tags/langfuse-v0.1.1")).toBe(true);
    expect(originOf("@agboss/langfuse")?.ref.test("refs/tags/langfuse-v0.1.1-rc.1")).toBe(true);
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

  it("a commit is exactly forty lowercase hex digits, and a dependency of another shape is passed over", () => {
    const none = "the statement names no commit of the repository";
    const commit = "af1db00aa9bcb0b5d2b8046f51ae83ad05c6a3fe";
    for (const bad of [`${commit}a`, `x${commit}`, commit.slice(0, 39), 5, null, [commit]])
      expect(
        claimsOf(
          edited(
            (s) => (s.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = bad),
          ),
          SAN,
          claimed,
        ),
      ).toBe(none);
    const mixed = edited((s) => {
      const good = s.predicate.buildDefinition.resolvedDependencies[0];
      s.predicate.buildDefinition.resolvedDependencies = [
        { uri: 5, digest: { gitCommit: commit } },
        { uri: good.uri, digest: { gitCommit: 7 } },
        { uri: null },
        null,
        good,
      ];
    });
    expect(claimsOf(mixed, SAN, claimed)).toEqual({ commitHash: commit });
  });

  it("a certificate that names no trigger does not vouch for a release build", () => {
    expect(claimsOf(statement, SAN, claimed, { ...FACTS, trigger: undefined })).toBe(
      "the certificate does not say a push, a release or a dispatch started the build",
    );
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
