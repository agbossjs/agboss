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
   fallback chain, `modelIdentityDigest` without the transport endpoint, decision 74) and `prompts` by slot (the
   digest of the text the model reads, variables resolved — so a prompt variable read from another environment
   is seen). The key is the canonical selection (`prod`, `prod,economy`).
4. **An attestation is the attester's SSHSIG** in `agboss.build-attestation.v1`, over the manifest hash, the
   `registryGenesisHash` it is bound to and the registry sequence at signing (a retired attester counts only
   before its retirement record: `retire` is the rotation of a key that did not leak, because the attester
   chooses the sequence it declares and so could backdate to any point between its addition and its
   retirement — a key that may have been compromised is revoked, and the minimum sequence raised). It is made by the gate (`gate run protected` / `release`, #1464), never
   by `build`. Verification is `node:crypto` alone against the operator's `signers.jsonl` (`AGBOSS_SIGNERS_PATH`; a copy inside the attested directory is not read where the root is pinned) and the pinned root (`AGBOSS_SIGNERS_ROOT`, with `AGBOSS_SIGNERS_MINIMUM_SEQUENCE` and `AGBOSS_SIGNERS_PATH` both required beside it and a malformed minimum an error: the operator's copy is named, never found silently in the working directory or a directory a build can overwrite): no network, no `ssh-keygen`. An `active` or
   `retired` attester counts (an attested build restarts after its key was rotated), a `revoked` one does not.
5. **Start fails closed, before anything starts.** Where `AGBOSS_SIGNERS_ROOT` is set a missing manifest, or an
   active profile the manifest does not attest, refuses the start; so does a composite selection that is not
   attested as that exact combination while any member is. Where it is not set, a manifest that seals
   `policyAttestedProfiles` is still honoured for those profiles, and a project with no manifest starts as it
   always did (Day 0). For a profile that must be attested start recomputes the file inventory (modified,
   missing and unexpected files), the registry and the attestation, the framework version, and the active
   profile's workflows, runtime configuration, models and prompts, and refuses naming what differs — files,
   workflows and slots, never a value.
6. **One override, with a reason.** `AGBOSS_UNATTESTED_START_REASON=<reason>` lets an unattested build start
   (decision 63: no second variable). The reason (one line, bounded) is in the start log, the health report
   (`build` component, `Degraded`); a metric of the build is owed; a switch with no reason is refused.
7. **A model served as another snapshot is held, not trusted.** Start stays offline: no probe. Where a provider
   reports the model it served and the attested manifest sealed an explicit `modelSnapshot` for the agent's slot,
   a reply from any other is discarded before a tool or an effect sees it, its spend is counted, and the tree is
   held by the framework (`HoldReason.ModelSnapshotMismatch`, `[model.snapshot-mismatch]`) with `heldByBuildId`
   the manifest hash. An unattested or overridden build seals nothing, so nothing is held. Outside a workflow
   tree the commands that call models refuse with exit 8 (#1464's eval gate).
8. **What an attestation means, and what it does not.** It says: the files in this directory, under this
   lockfile and these compiler options, with this configuration, these models and these prompts, are what a
   gate run passed, and a key the registry the platform pins trusts says so. It does not say the code is
   correct, that `node_modules` is the bytes npm served (the lockfile digest and `packageProvenance` stand for
   that, #1485), or that a provider's snapshot behaves: only that it is the one named.

## Not decided here

The verification of `packageProvenance` (#1485: the field is in the format, `build` leaves it `null`), the gate
that issues attestations (#1464), `buildSequence` (#1465) and the `liftHold` rule that never bypasses
`[model.snapshot-mismatch]` (it lands with `app.liftHold`).
