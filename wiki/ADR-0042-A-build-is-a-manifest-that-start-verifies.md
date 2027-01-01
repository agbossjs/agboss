# ADR-0042: A build is a manifest, and start verifies it

Status: accepted (#1461; #1453 decisions 28, 39, 51, 63, 67, 69, 73, 74 and 80). Builds on ADR-0038 (the signed
ledger, the attester) and ADR-0040 (the framework's hold).

## Context

A baseline, an approval, a judge's surface and a resume check are bound to hashes computed in CI, and nothing
bound the process that serves users to them. `configHash` strips functions and operational limits, so a changed
`execute` body gave the same hash; an instance could run another profile, another dependency, a prompt variable
read from another environment or uncommitted code, and nobody saw it. A compiled language deploys what was
checked; here the source is compiled again at every start.

## Decision

1. **One file says what a build is: `agboss.manifest.json`, in the build's output directory.** It is written by
   `agboss build`, attested by the gate, verified by start. Its `manifestHash` (the canonical digest of the
   manifest without its `attestation`) is the build's `buildId` (decision 51): signing never changes it. The
   other two identities stay where they are: `snapshotHash` and `buildSequence` are #1465's, `configHash` is
   per workflow.
2. **The manifest links source, files and configuration.** `formatVersion`; `coreVersion`; `lockfileDigest`
   (the lockfile stands for `node_modules`: no reproducible build is claimed); `tsconfigDigest` (the
   runtime-affecting compiler options, never part of a node's digest, decision 80); `sourceDigests` (the shared
   analyzer's component digest by class); `files` (relative path to sha256 of every regular file of the
   output directory but maps and declarations — code, `package.json`, configs, addons, modules; no symbolic
   link, no `node_modules` inside) and `runtimeArtifactDigest`
   (the digest of `files`); `policyAttestedProfiles`; `profiles`; `packageProvenance`. It holds references and
   digests, never a value of the environment, a prompt's text or a key.
3. **Per profile, what a start resolves.** `profiles.<canonical key>` holds `workflows` (`configHash` by name),
   `runtimeConfigHash` (what `configHash` strips: operational limits and counts, the model providers' driver
   settings with `EnvRef`s as the declared reference, budgets' scopes, storage drivers; a credential-named field
   is only "set"), `models` by slot (`<workflow>/<kind>:<name>`: provider, model, `modelSnapshot`,
   `snapshotKind` `pinned` / `observed` / `unversioned-alias` by one grammar, generation parameters, the
   fallback chain — each hop of the provider's `fallback` in order: its provider, the model it is asked for in
   place of the slot's, its `snapshotKind`; always empty for an embedding model —, `modelIdentityDigest` without
   the transport endpoint, decision 74) and `prompts` by slot (the
   digest of the text the model reads, variables resolved — so a prompt variable read from another environment
   is seen). The key is the canonical selection (`prod`, `prod,economy`).
4. **An attestation is the attester's SSHSIG** in `agboss.build-attestation.v1`, over the manifest hash, the
   `registryGenesisHash` it is bound to and the registry sequence at signing (a retired attester counts only
   before its retirement record: `retire` is the rotation of a key that did not leak, because the attester
   chooses the sequence it declares and so could backdate to any point between its addition and its
   retirement — a key that may have been compromised is revoked, and the minimum sequence raised). It is made by the gate (`gate run protected` / `release`, #1464), never
   by `build`. Verification is `node:crypto` alone against the operator's `signers.jsonl` (`AGBOSS_SIGNERS_PATH`; a copy inside the attested directory is not read where the root is pinned) and the pinned root (`AGBOSS_SIGNERS_ROOT`, with `AGBOSS_SIGNERS_CHECKPOINT` and `AGBOSS_SIGNERS_PATH` both required beside it and a malformed checkpoint an error: the operator's copy is named, never found silently in the working directory or a directory a build can overwrite): no network, no `ssh-keygen`. An `active` or
   `retired` attester counts (an attested build restarts after its key was rotated), a `revoked` one does not.
5. **Start fails closed, before anything starts.** Where `AGBOSS_SIGNERS_ROOT` is set a missing manifest, or an
   active profile the manifest does not attest, refuses the start; so does a composite selection that is not
   attested as that exact combination while any member is. Where it is not set, a manifest that seals
   `policyAttestedProfiles` is still honoured for those profiles, and a project with no manifest starts as it
   always did (Day 0). For a profile that must be attested start recomputes the file inventory (modified,
   missing and unexpected files), the registry and the attestation, the framework version, and the active
   profile's workflows, runtime configuration, models and prompts, and refuses naming what differs — files,
   workflows and slots, never a value. The process of an isolated child is checked at its own start, against the manifest its parent was checked with. It verifies the signature, the files and the profile again itself. Where its parent was held to no manifest it looks for none either; with `AGBOSS_SIGNERS_ROOT` set a missing manifest is refused there too.
6. **One override, with a reason.** `AGBOSS_UNATTESTED_START_REASON=<reason>` lets an unattested build start
   (decision 63: no second variable). It does not let through a manifest whose format this version does not read:
   nothing in it can be compared, so that start is refused (`[build.format-unsupported]`) until the build is written
   and attested again with this version; a profile that manifest does not list as attested still starts where the
   root is not pinned. The reason (one line, bounded) is in the start log, the health report
   (`build` component, `Degraded`); the metric `agboss.instance.build` carries it too; a switch with no reason is refused.
7. **A model served as another snapshot is held, not trusted.** Start stays offline: no probe. Where a provider
   reports the model it served and the attested manifest sealed an explicit `modelSnapshot` for the agent's slot,
   a reply from any other is discarded before a tool or an effect sees it, its spend is counted, and the tree is
   held by the framework (`HoldReason.ModelSnapshotMismatch`, `[model.snapshot-mismatch]`) with `heldByBuildId`
   the manifest hash. A reply of a fallback is compared with the hop that answered, never with the slot's own
   snapshot: a hop the manifest seals is no mismatch (compared with its own snapshot where it has one), a
   provider or model outside the sealed chain is. An unattested or overridden build seals nothing, so nothing is held. Outside a workflow
   tree the commands that call models refuse with exit 8 (#1464's eval gate).
8. **What an attestation means, and what it does not.** It says: the files in this directory, under this
   lockfile and these compiler options, with this configuration, these models and these prompts, are what a
   gate run passed, and a key the registry the platform pins trusts says so. It does not say the code is
   correct, that `node_modules` is the bytes npm served (the lockfile digest and `packageProvenance` stand for
   that, #1485), or that a provider's snapshot behaves: only that it is the one named.
9. **`packageProvenance` is the framework's own packages, verified by the gate and compared by start (#1485,
   decisions 64, 66 and 74).** `agboss gate run protected` and `release` run a `supply-chain` stage right after
   `gate check` and before `tests.command`, the eval, the build and the attestation, so a compromised `@agboss/*`
   package never runs with the project's secrets or burns a holdout query. For every `@agboss/*` package the
   project's lockfile resolves (`package-lock.json` v2/v3, `pnpm-lock.yaml` v6/v9, Yarn Classic `yarn.lock`; the
   one `agboss build` digests) it fetches npm's attestation from
   `/-/npm/v1/attestations/<name with / as %2F>@<version>` and verifies, in pure JavaScript with
   `@sigstore/verify` and `@sigstore/tuf` (in `@agboss/cli` only; the trusted root is cached in `<XDG_CACHE_HOME or ~/.cache>/agboss/tuf`, never inside
   the project under review — a fresh temporary folder when that path falls inside it — so a
   rotation of Fulcio's or Rekor's keys arrives as a TUF update): the DSSE signature, the Fulcio certificate of
   GitHub Actions' issuer, the inclusion in Rekor; then that the statement is SLSA provenance of this package at
   this version, of the very bytes the lockfile's `sha512` integrity pins, built by the release workflow of the
   package's canonical repository (a table built into the CLI: `@agboss/core` and `cli`, `langfuse`, `skills`
   from `agbossjs/agboss`; `postgres`, `mongodb`, `redis`, `mysql`, `github`, `telegram`, `slack` and
   `opensearch` from their own repositories, each released by its `.github/workflows/release.yml` from tags
   `<name>-v<semver>`; a package of the scope the table does not name fails closed), the certificate's identity
   being that workflow, the ref a version tag of that package (never a branch), the runner GitHub-hosted and the
   event a push, a release or a dispatch — the last four read from the certificate's Fulcio extensions, never from
   the statement, and refused when missing. A project folder holding two lockfile formats (`npm-shrinkwrap.json`, `package-lock.json`, `pnpm-lock.yaml`,
   `yarn.lock`, Bun's) is refused, Bun's are not read, and the copy the application resolves (the nearest
   `node_modules/<name>` from its folder up to the lockfile's) must exist, be the verified version and, for npm and
   pnpm, be the one the package manager's own install record pins to the verified bytes, or it is a mismatch. A bundle that is genuine and for another package, version, bytes, repository or workflow
   is a replay and is refused. The entries sealed are `version`, `integrity`, `developmentOnly`, `status`,
   `repository`, `workflow`, `commitHash`, `transparencyLogEntry`, `verifiedAt` (and `overrideReason`);
   `developmentOnly` is `true` only where the lockfile and `package.json` agree the package is a development
   dependency, and `false` when ambiguous. A missing or failed provenance is `[supply-chain.provenance-missing]` or
   `[supply-chain.provenance-mismatch]`, a workspace, `file:` or URL package
   `[supply-chain.unverified-local-package]`: exit 7, `failedStage: "supply-chain"`. An air-gapped mirror that
   strips the bundles declares `supplyChain: { allowUnverifiedPackages: [{ packageName, reason, expiresAt? }] }`
   in `gates.yaml` — a line of the policy, so it is signed with the rest of it (#1466) — and the package is sealed
   `overridden`, with the installed version where the lockfile has none, and where `gates.yaml` names an exception the signature of the policy is checked as data first (decision 131, 132) (an exception excuses a package with no provenance or a workspace link only: a bundle that verifies
   for something else, other bytes than the lockfile pins or an `npm:` alias that puts one package under another's
   name is evidence of tampering and always stops the gate) with its reason, named in the start log and the health report
   (`[supply-chain.provenance-overridden]`, `Degraded`). **Start stays offline:** it compares the installed
   `@agboss/*` packages (`@agboss/core` by the running module, the others by the nearest `node_modules` up from
   the build's folder) with the sealed table, refuses a different version or a missing package that is not
   `developmentOnly`, and lets a `developmentOnly` one (the CLI, pruned by `npm ci --omit=dev`) be absent. The
   attestation covers `packageProvenance`, so it cannot be edited away. `agboss check`, `agboss gate check` and
   start make no network call; third-party dependencies are not checked in 0.1.2.

## Decided elsewhere

`buildSequence` is in [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots) (#1465). A tree held for
`[model.snapshot-mismatch]` is lifted on its own only by an attested build or an explicit override ([Held executions](Held-executions)).
