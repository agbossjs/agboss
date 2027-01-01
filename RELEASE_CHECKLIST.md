# AGBoss release runbook — the train (from `0.1.1`)

> **Embargo:** no automation or AI agent publishes to npm, pushes a release tag, creates a GitHub
> Release or switches `agboss.dev` to a new published version. Every step marked
> **⚠️ [PUBLIC / IRREVERSIBLE]** is run by the maintainer, by hand. Everything before them is
> prepared so that each is one command.

A release is a **train** of packages, one version for all, published in this order — each car only
once the one before is on npm (#691):

| #   | Repository            | Tag                 | Publishes                          | Rides on                                |
| --- | --------------------- | ------------------- | ---------------------------------- | --------------------------------------- |
| 1   | `agbossjs/agboss`     | `vX.Y.Z`            | `@agboss/core`, then `@agboss/cli` | —                                       |
| 2   | `agbossjs/postgres`   | `postgres-vX.Y.Z`   | `@agboss/postgres`                 | `@agboss/core@X.Y.Z` from npm (its pin) |
| 3   | `agbossjs/mongodb`    | `mongodb-vX.Y.Z`    | `@agboss/mongodb`                  | `@agboss/core@X.Y.Z` from npm (its pin) |
| 4   | `agbossjs/redis`      | `redis-vX.Y.Z`      | `@agboss/redis`                    | `@agboss/core@X.Y.Z` from npm (its pin) |
| 5   | `agbossjs/mysql`      | `mysql-vX.Y.Z`      | `@agboss/mysql`                    | `@agboss/core@X.Y.Z` from npm (its pin) |
| 6   | `agbossjs/github`     | `github-vX.Y.Z`     | `@agboss/github`                   | `@agboss/core@X.Y.Z` from npm (its pin) |
| 7   | `agbossjs/telegram`   | `telegram-vX.Y.Z`   | `@agboss/telegram`                 | `@agboss/core@X.Y.Z` from npm (its pin) |
| 8   | `agbossjs/slack`      | `slack-vX.Y.Z`      | `@agboss/slack`                    | `@agboss/core@X.Y.Z` from npm (its pin) |
| 9   | `agbossjs/opensearch` | `opensearch-vX.Y.Z` | `@agboss/opensearch`               | `@agboss/core@X.Y.Z` from npm (its pin) |

Car 9 rides from `0.1.4`. The first publish of a package npm does not have yet cannot use tokenless publishing:
the maintainer adds `NPM_TOKEN` to the `npm` environment of `agbossjs/opensearch` before its tag.

Cars 5–8 ride from `0.1.3` (#1520, #1535): each publishes with the same tokenless OIDC
`.github/workflows/release.yml` (#1484), and the CLI's built-in provenance table
(`packages/agboss-cli/src/supply-chain/framework-provenance.ts`, #1485) already names each repository, workflow
and tag prefix, so `agboss gate run protected` verifies them from their first release.

Each repository's `.github/workflows/release.yml` publishes on its own tag with
`npm publish --provenance --access public`, and refuses — publishing nothing — when the tag is not
the package's version, the commit is not on `main`, or that repository's CI did not pass on a push of
that exact commit (`scripts/release/ci-gate.mjs` waits while it runs). A car after the core also
refuses unless its `.agboss-version.json` takes the core **from the registry** (`"source":
"registry"`) at a version on npm, the one its peer dependency names (`^X.Y.Z`): it was built and
tested on exactly what users install. A re-run is safe: a version already on npm from the same
commit is left alone, from another commit the run fails. Every pull request that touches a release
workflow runs its dry run (`npm publish --dry-run`), and **Actions → Release → Run workflow** runs it
by hand; neither ever publishes.

All four repositories have the release path today: `.github/workflows/release.yml`,
`scripts/release/release-plan.mjs` and `ci-gate.mjs` (the tag prefix comes from the package's name),
`scripts/pin-framework.mjs` and the registry mode of `scripts/pack-framework.mjs`. A car rides when
its 0.1.1 issues are done; a car that is not ready waits for the next release, it never holds the
train.

All commands start with `set -euo pipefail` and use `$WORKSPACE_ROOT`, the folder holding the
clones; scratch work goes under `worktrees.noindex`. `set -e` does not stop a script when a command
fails inside an `&&` list, so every chain of a block ends in `|| exit 1` (and what must follow a
chain, such as opening the pull request, is part of it): a failed step stops the block, nothing after
it runs:

```bash
set -euo pipefail
export WORKSPACE_ROOT="/Users/pavelravvich/projects/agboss"
export RELEASE_VERSION="0.1.1"
export SCRATCH="$WORKSPACE_ROOT/worktrees.noindex/release-$RELEASE_VERSION"
mkdir -p "$SCRATCH"

# The release branch of a repository: release/$RELEASE_VERSION, the one branch CI lets edit CHANGELOG.md.
# Reuses it (local, then origin); else cuts it from origin/main — always the current main, never from a
# prepared chore branch (#691: the old chore/691-version-* branches are superseded). Run it inside the
# repository. Every line stops the function: bash switches `set -e` off inside a function called in an
# `&&` chain, so each command ends in `|| return 1`.
release_branch() {
  local local_ref=0 remote_ref=0 foreign rc
  git fetch origin || return 1
  # show-ref exits 1 for a missing ref; any other status is an error, never "missing"
  git show-ref --verify --quiet "refs/heads/release/$RELEASE_VERSION" || local_ref=$?
  test "$local_ref" -le 1 || return 1
  git show-ref --verify --quiet "refs/remotes/origin/release/$RELEASE_VERSION" || remote_ref=$?
  test "$remote_ref" -le 1 || return 1
  if [ "$local_ref" = 0 ]; then
    if [ "$remote_ref" = 0 ]; then
      # a commit only on origin's branch (a review fix, the maintainer's second clone) is never guessed
      # about and never pushed over: stop. `git cherry` marks with `+` what the local branch lacks, a
      # rebased copy of its own commits (`-`) is not foreign.
      foreign="$(git cherry "release/$RELEASE_VERSION" "origin/release/$RELEASE_VERSION")" || return 1
      rc=0
      printf '%s\n' "$foreign" | grep -q '^+' || rc=$?
      case "$rc" in
        0)
          echo "origin/release/$RELEASE_VERSION has commits this clone does not; nothing was changed:" >&2
          git log --oneline "release/$RELEASE_VERSION..origin/release/$RELEASE_VERSION" >&2 || return 1
          echo "Recovery: to keep them, git switch release/$RELEASE_VERSION, then git rebase origin/release/$RELEASE_VERSION, then rerun the step. To drop them on purpose (the maintainer's call): git branch -D release/$RELEASE_VERSION, then git push origin --delete release/$RELEASE_VERSION, then rerun." >&2
          return 1 ;;
        1) ;;
        *) return 1 ;;
      esac
    fi
    git switch "release/$RELEASE_VERSION" || return 1
  elif [ "$remote_ref" = 0 ]; then
    git switch -c "release/$RELEASE_VERSION" "origin/release/$RELEASE_VERSION" || return 1
  else
    git switch --no-track -c "release/$RELEASE_VERSION" origin/main || return 1
  fi
}

# Commit the index with the message $1 unless nothing is staged (`git diff --cached --quiet` exits 0
# for nothing, 1 for changes; any other status is an error and stops).
commit_staged() {
  local rc=0
  git diff --cached --quiet || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) git commit -m "$1" || return 1 ;;
    *) return 1 ;;
  esac
}

# Fold the changes/ fragments into the version's CHANGELOG.md section (the unreleased one is dated; see
# changes/README.md), format it with the repository's own prettier (the script keeps each entry's text, not prettier's
# line breaks: a code span that wraps, a list item of two paragraphs) and commit it. A rerun is safe. Run it inside the
# repository, on release/$RELEASE_VERSION.
assemble_changelog() {
  local today
  today="$(date -u +%Y-%m-%d)" || return 1
  node scripts/changelog-assemble.mjs "$RELEASE_VERSION" --date "$today" || return 1
  npx --no-install prettier --write CHANGELOG.md > /dev/null || return 1
  git add -A changes CHANGELOG.md || return 1
  commit_staged "chore($1#691): changelog $RELEASE_VERSION" || return 1
}

# A satellite's own version: package.json and package-lock.json (the pin's `version` is written by
# pin-framework in Step 6), committed. Run it inside the repository, on release/$RELEASE_VERSION.
bump_version() {
  local name
  name="$(node -p "require('./package.json').name")" || return 1
  test -n "$name" || return 1
  npm version "$RELEASE_VERSION" --no-git-tag-version --allow-same-version > /dev/null || return 1
  git add package.json package-lock.json || return 1
  commit_staged "chore(agbossjs/agboss#691): $name $RELEASE_VERSION" || return 1
}

# Drop the `Not published to npm yet` note from README.md (mongodb: the sentence at the end of the
# first quote; redis: the line `> Not published to npm yet: it ships with the 0.1.1 release.` and the
# blank line after it) and commit it, before the pin commit. Nothing to do (and no commit) when the
# README has no such note — postgres — or the note is already gone (grep exits 1 for no match; any
# other status is an error). Run it inside the repository, on release/$RELEASE_VERSION.
drop_unpublished_note() {
  local rc=0 tmp
  grep -q 'Not published to npm yet' README.md || rc=$?
  case "$rc" in 0) ;; 1) return 0 ;; *) return 1 ;; esac
  tmp="$(mktemp "${TMPDIR:-/tmp}/readme.XXXXXX")" || return 1
  sed -e 's/ Not published to npm yet\.$//' \
    -e '/^> Not published to npm yet: it ships with the .* release\.$/{N;d;}' README.md > "$tmp" || return 1
  cat "$tmp" > README.md || return 1
  rm -f "$tmp" || return 1
  rc=0
  grep -q 'Not published to npm yet' README.md || rc=$?
  test "$rc" = 1 || return 1
  git add README.md || return 1
  commit_staged "docs(agbossjs/agboss#691): drop the not-published note from the README" || return 1
}

# Open the release PR of a repository (agbossjs/<repo>) unless one is open from release/$RELEASE_VERSION.
open_release_pr() {
  local n
  n="$(gh pr list -R "$1" --head "release/$RELEASE_VERSION" --state open --json number --jq length)" || return 1
  test "$n" -gt 0 || gh pr create -R "$1" --fill --base main || return 1
}

# Push release/$RELEASE_VERSION with a lease on exactly what release_branch fetched of origin's branch
# (none there: the branch must not exist), so a commit pushed meanwhile is refused, never overwritten.
# Run it inside the repository, on release/$RELEASE_VERSION.
push_release_branch() {
  local ref="refs/remotes/origin/release/$RELEASE_VERSION" rc=0 expect=""
  git show-ref --verify --quiet "$ref" || rc=$?
  case "$rc" in
    0) expect="$(git rev-parse "$ref")" || return 1 ;;
    1) ;;
    *) return 1 ;;
  esac
  git push --force-with-lease="release/$RELEASE_VERSION:$expect" origin HEAD || return 1
}

# The ids of the release workflow's runs started by a push of the tag $2 in the repository $1.
release_run_ids() {
  gh run list -R "$1" --workflow release.yml --event push --branch "$2" --limit 100 --json databaseId --jq '.[].databaseId' || return 1
}

# Watch the run the push of the tag $2 started in the repository $1 and fail when it fails. $3 is the
# output of release_run_ids taken BEFORE the push: a run of the tag that already existed (a deleted and
# re-pushed tag) or a pull request's dry run is never the one watched. Waits for the run to appear
# (RELEASE_RUN_TRIES polls, RELEASE_RUN_POLL seconds apart; 60 x 5 s), then fails.
watch_release_run() {
  local repo="$1" tag="$2" before="$3" sha ids candidate id="" rc tries=0
  sha="$(git rev-parse "$tag^{commit}")" || return 1
  while [ -z "$id" ]; do
    ids="$(gh run list -R "$repo" --workflow release.yml --event push --branch "$tag" --commit "$sha" --limit 100 --json databaseId --jq '.[].databaseId')" || return 1
    for candidate in $ids; do
      rc=0
      printf '%s\n' "$before" | grep -qxF "$candidate" || rc=$?
      case "$rc" in
        0) ;;
        1) id="$candidate"; break ;;
        *) return 1 ;;
      esac
    done
    if [ -z "$id" ]; then
      tries=$((tries + 1))
      if [ "$tries" -ge "${RELEASE_RUN_TRIES:-60}" ]; then
        echo "no release run for $tag in $repo after $tries looks" >&2
        return 1
      fi
      sleep "${RELEASE_RUN_POLL:-5}" || return 1
    fi
  done
  gh run watch -R "$repo" "$id" --exit-status || return 1
}
```

---

## Step 0 — Once per repository: the `npm` environment and its secret

The publish job runs in a GitHub environment named `npm`; its secret `NPM_TOKEN` is the only
credential that can publish.

1. **An npm token.** On npmjs.com (account of a maintainer of the `@agboss` scope, 2FA on): Access
   Tokens → Generate New Token → **Granular Access Token**, permission **Read and write** on the
   **`@agboss` scope** (not on single packages: `@agboss/postgres`, `@agboss/mongodb`,
   `@agboss/redis` do not exist yet, and a token limited to packages cannot
   create them), expiry as short as the release needs (e.g. 7 days). Publishing from CI must not ask
   for an OTP, so the token must be allowed to publish without one.
2. **The environment, per repository** (agbossjs/agboss, agbossjs/postgres, and each later car):
   Settings → Environments → New environment `npm`; **Required reviewers**: the maintainer (each
   publish waits for an approval click); **Deployment branches and tags**: Selected — the tag pattern
   of that repository (`v*`, `postgres-v*`, …).
3. **The secret:**

   ```bash
   set -euo pipefail
   gh secret set NPM_TOKEN --env npm -R agbossjs/agboss      # paste the token when asked
   gh secret set NPM_TOKEN --env npm -R agbossjs/postgres
   gh secret list --env npm -R agbossjs/agboss && gh secret list --env npm -R agbossjs/postgres || exit 1
   ```

- **Expected:** both listings show `NPM_TOKEN`. Revoke the token on npmjs.com after the train.
- **Stop if** the environment cannot be restricted to the tag pattern.

## Step 1 — Every issue of the release is done

```bash
set -euo pipefail
gh issue list -R agbossjs/agboss --milestone "$RELEASE_VERSION" --state open
gh pr list -R agbossjs/agboss --state open && gh pr list -R agbossjs/postgres --state open || exit 1
```

- **Expected:** nothing open that the maintainer has not deferred to the next milestone.

## Step 2 — The release-prep PRs: versions and changelogs, merged last

The version bump waits on its branch until everything else is on `main` (#691): `release/<version>`
in agbossjs/agboss (`packages/agboss`, `packages/agboss-cli` and the CLI's `@agboss/core`
dependency at the version, the root `package.json`, `package-lock.json`, `CHANGELOG.md` — the
version's section dated), assembled from the `changes/` fragments by
`node scripts/changelog-assemble.mjs <version>` (#981): the fragments go into the version's
`## [<version>] — unreleased` section and its heading gets the date; a branch `release/*` is the one
CI lets edit `CHANGELOG.md`. The branch does not exist until release time: `release_branch` (above)
cuts it from the current `origin/main`, in every repository; the version bump is made on it by the
commands of the step (the core's version fields are already at the version on `main`, the chain checks
it; a satellite's are set by `bump_version`). The old `chore/691-version-<version>` branches and their
pull requests (agbossjs/postgres#45, agbossjs/mongodb#11, agbossjs/redis#4) are superseded and not
used — their changelog and version edits would conflict with `main` and date the section early; they
are left on origin, and the release PR is cut fresh from `release/<version>`.

```bash
set -euo pipefail
cd "$WORKSPACE_ROOT/agboss" && release_branch && git rebase origin/main && \
  test "$(node -p "require('./packages/agboss/package.json').version")" = "$RELEASE_VERSION" && \
  assemble_changelog "" && \
  npm ci && REAL_TMPDIR="$(realpath "$TMPDIR")" && TMPDIR="$REAL_TMPDIR" make check && npm run check:packed && \
  node scripts/release/release-plan.mjs --tag "v$RELEASE_VERSION" && \
  push_release_branch && \
  open_release_pr agbossjs/agboss || exit 1
```

- **Expected:** `release-plan` prints `vX.Y.Z: @agboss/core@X.Y.Z, then @agboss/cli@X.Y.Z`; the PR's
  `check` and its `Release / dry run` pass; then squash-merge it.

## Step 3 — The candidate: `main`, the packed packages, the examples

```bash
set -euo pipefail
cd "$WORKSPACE_ROOT/agboss" && git switch main && git pull --ff-only origin main && \
  RELEASE_SHA="$(git rev-parse HEAD)" && export RELEASE_SHA && echo "RELEASE_SHA=$RELEASE_SHA" && \
  npm ci && REAL_TMPDIR="$(realpath "$TMPDIR")" && TMPDIR="$REAL_TMPDIR" make check && \
  AGBOSS_NPM_BEFORE="$(date -u +%Y-%m-%dT%H:%M:%SZ)" && export AGBOSS_NPM_BEFORE && npm run check:packed && \
  npm pack -w @agboss/core --pack-destination "$SCRATCH" > /dev/null && \
  rm -rf "$SCRATCH/audit-core" && mkdir -p "$SCRATCH/audit-core" && \
  (cd "$SCRATCH/audit-core" && npm init -y > /dev/null && \
    npm install --no-fund --before="$AGBOSS_NPM_BEFORE" "$SCRATCH/agboss-core-$RELEASE_VERSION.tgz" && \
    npm audit --omit=dev) && \
  npm pack -w @agboss/cli --pack-destination "$SCRATCH" > /dev/null && \
  rm -rf "$SCRATCH/audit-cli" && mkdir -p "$SCRATCH/audit-cli" && \
  (cd "$SCRATCH/audit-cli" && npm init -y > /dev/null && \
    npm install --no-fund --before="$AGBOSS_NPM_BEFORE" "$SCRATCH/agboss-core-$RELEASE_VERSION.tgz" \
      "$SCRATCH/agboss-cli-$RELEASE_VERSION.tgz" && \
    npm audit --omit=dev --audit-level=high) && \
  npm pack --dry-run -w @agboss/core 2>&1 | grep -c ' src/' && \
  gh run list -R agbossjs/agboss --workflow ci.yml --commit "$RELEASE_SHA" --event push || exit 1
```

- **Expected:** `make check` and `check:packed` pass (the packed packages in a project of their own,
  #497; every source map's sources shipped and a core stack frame that opens, #645 — the tarball
  ships `src/`), `found 0 vulnerabilities` for the packed `@agboss/core` installed in a project of
  its own — what a user installs —, no high or critical finding for the packed `@agboss/cli` with it
  (#791: `--audit-level=high` fails the step on one; the moderate `@hono/node-server` 1.x under
  `@langchain/langgraph-api`'s `@hono/node-ws` has no fixed 1.x release), a non-zero count of `src/` files, and main's `CI` run for
  `$RELEASE_SHA` is `completed success` (or in progress — the release job waits for it).
- **A cold mutation run of every shard is green on `$RELEASE_SHA`** (#1356): dispatch it on the release head
  (`gh workflow run mutation-nightly.yml -R agbossjs/agboss --ref main -f shards=all`) and wait for
  `gh run list -R agbossjs/agboss --workflow mutation-nightly.yml --commit "$RELEASE_SHA"` to show `completed success`.
  **Stop** on a red or missing run.
- **The fault-suite gate (every car, #1666): no tag while any fault suite is red or unexplained.**
  0.1.3 shipped a bug that the mongodb fault suite's scenario 17b had caught, but only intermittently
  (agbossjs/agboss#1666: an ended history record with no input was unreadable on JSON stores), and a
  single green run is not evidence against an intermittent red. Before tagging **any** car:
  1. Run its fault suite **at least 3 times, locally and cold**: one run after another, each from a
     clean checkout state (`git clean -fdX`, `npm ci`), with no container, cache or build left over
     from the run before. For the core, in `packages/agboss`: `npx vitest run --project faults`; for a
     store repo: `npm run test:faults` (on the registry's core, as in Step 6). All three runs are green.
     A scenario that is red once in three is red: it is a failure, never a flake to rerun until it
     passes.
  2. Read the last nightly runs on `main` of **every** store repo (postgres, mongodb, redis, and each
     further car), not only the repository being released, with
     `gh run list -R agbossjs/<repo> --branch main --event schedule --limit 7` (the mutation and any
     fault nightly), and open each red run. An open issue "Nightly … is red" counts as a red run.
  3. **Any fault-suite red in any repository blocks every release** until its root cause is known:
     the cause is written on the issue, and the fix (never a raised timeout, a retry or a skipped
     scenario) is on `main` of that repository and its suite is run 3 times cold again. **Stop** until then.
- The audit is of that project, never of this repository's lockfile (#790):
  `npm audit --omit=dev -w @agboss/core` also counts the core's optional peers (`vitest`,
  `@typescript-eslint/utils` — npm installs them for no user, who picks their versions), the
  private flow-patterns example's dependencies and the lockfile's own resolutions; those are the
  repository's dev tooling, kept current by its own updates, not the release's gate.
- Then run **[Examples against the release candidate](#examples-against-the-release-candidate-every-release-from-011-489)**
  below (steps 1 and 2) on `$WORKSPACE_ROOT/agboss` at `$RELEASE_SHA`. **Stop** on any failure.

## Step 4 — ⚠️ [PUBLIC / IRREVERSIBLE] Car 1: tag the core

```bash
set -euo pipefail
cd "$WORKSPACE_ROOT/agboss" && \
  test "$(git rev-parse HEAD)" = "$RELEASE_SHA" && test -z "$(git status --short)" && \
  if npm view "@agboss/core@$RELEASE_VERSION" version > /dev/null 2>&1; then echo "already on npm"; exit 1; fi && \
  RUNS_BEFORE="$(release_run_ids agbossjs/agboss "v$RELEASE_VERSION")" && \
  git tag -a "v$RELEASE_VERSION" -m "Release v$RELEASE_VERSION" "$RELEASE_SHA" && \
  git push origin "v$RELEASE_VERSION" && \
  watch_release_run agbossjs/agboss "v$RELEASE_VERSION" "$RUNS_BEFORE" || exit 1
```

- Approve the `npm` environment's deployment when GitHub asks (Actions → the run → Review
  deployments).
- **Expected:** the run's steps print `ready`, `CI ... passed`, then
  `@agboss/core@X.Y.Z: sha512-…` and `@agboss/cli@X.Y.Z: sha512-…` (the registry serves the tarballs
  that were packed).
- **Stop if** the run fails before publishing: fix on `main`, delete the tag
  (`git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`) and start again at Step 3. If it fails
  between the two packages, re-run the job: the core is left alone, the CLI is published.

## Step 5 — Verify the core from npm

```bash
set -euo pipefail
test "$(npm view "@agboss/core@$RELEASE_VERSION" version)" = "$RELEASE_VERSION"
test "$(npm view "@agboss/cli@$RELEASE_VERSION" version)" = "$RELEASE_VERSION"
test "$(npm view "@agboss/core@$RELEASE_VERSION" gitHead)" = "$RELEASE_SHA"
npm view @agboss/core dist-tags --json && npm view @agboss/cli dist-tags --json || exit 1
# a project of its own, from the registry (AGBOSS_NPM_BEFORE: this install may take the release minutes old)
rm -rf "$SCRATCH/core-app" && cd "$SCRATCH" && \
  npm exec --yes --package="@agboss/cli@$RELEASE_VERSION" -- agboss create core-app --yes && \
  cd "$SCRATCH/core-app" && npm run check && npm test && npm audit signatures || exit 1
```

- **Expected:** `latest` is `X.Y.Z` on both; the new project passes `check` and `test`;
  `npm audit signatures` reports verified registry signatures and **attestations** (provenance) for
  `@agboss/core` and `@agboss/cli`.
- Then **[Examples against the release candidate](#examples-against-the-release-candidate-every-release-from-011-489)**
  step 3: the examples against the registry, with one example's live demo
  (`cd "$WORKSPACE_ROOT/agboss-examples/01-"*/ && npm run demo:live`, `OPENROUTER_API_KEY` set).

## Step 6 — ⚠️ [PUBLIC / IRREVERSIBLE] Car 2: `@agboss/postgres` on the published core

```bash
set -euo pipefail
cd "$WORKSPACE_ROOT/postgres" && release_branch && git rebase origin/main && \
  assemble_changelog "agbossjs/agboss" && bump_version && drop_unpublished_note && \
  node scripts/pin-framework.mjs --registry "$RELEASE_VERSION" && \
  test "$(node -p "require('./.agboss-version.json').source")" = registry && \
  npm ci && npm run pack:framework && npm run install:packed && \
  AGBOSS_POSTGRES_TEST_URL="${AGBOSS_POSTGRES_TEST_URL:?a PostgreSQL for the tests}" VITEST_MAX_FORKS=3 npm run check && \
  git add -u && commit_staged "chore(agbossjs/agboss#691): pin @agboss/core $RELEASE_VERSION from npm" && \
  push_release_branch && \
  open_release_pr agbossjs/postgres || exit 1
```

- **A rerun is safe, and never overwrites.** `release_branch` stops, printing the commits and a recovery,
  when `origin/release/<version>` has a commit this clone does not (a review fix on the PR, a second
  clone); `push_release_branch` leases exactly the origin head it fetched, so a commit pushed during the
  run is refused too (Steps 2 and 6).
- **If the chain stops after `pin-framework`** (a flaky `npm run check`, a failed `install:packed`): the
  pin is an unstaged edit (`.agboss-version.json`) and `git rebase` refuses to start on it. Undo it, then
  rerun the block above from its first line (the commits already made are kept, the pin is redone):

  ```bash
  set -euo pipefail
  git -C "$WORKSPACE_ROOT/postgres" restore .
  ```

- **Expected:** `pack:framework` prints `downloaded @agboss/core@X.Y.Z … (sha512-…)`; the PR's CI
  (`check` and the three fault-suite shards, all on the registry's core) and its `Release / dry run`
  pass. **The fault-suite gate of [Step 3](#step-3--the-candidate-main-the-packed-packages-the-examples)
  holds for this car before its tag** (#1666): `npm run test:faults` run 3 times cold in
  `$WORKSPACE_ROOT/postgres` on the pinned registry core, all green, and the last nightly runs on
  `main` of every store repo read; any fault-suite red in any repository **stops** the release.
  Squash-merge the PR, then tag the merged commit:

```bash
set -euo pipefail
cd "$WORKSPACE_ROOT/postgres" && git switch main && git pull --ff-only origin main && \
  POSTGRES_SHA="$(git rev-parse HEAD)" && export POSTGRES_SHA && \
  node scripts/release/release-plan.mjs --tag "postgres-v$RELEASE_VERSION" && \
  RUNS_BEFORE="$(release_run_ids agbossjs/postgres "postgres-v$RELEASE_VERSION")" && \
  git tag -a "postgres-v$RELEASE_VERSION" -m "Release @agboss/postgres $RELEASE_VERSION" "$POSTGRES_SHA" && \
  git push origin "postgres-v$RELEASE_VERSION" && \
  watch_release_run agbossjs/postgres "postgres-v$RELEASE_VERSION" "$RUNS_BEFORE" || exit 1
```

- Approve the `npm` deployment. **Expected:** `@agboss/postgres@X.Y.Z: sha512-…`. The job waits for
  main's CI on that commit (the fault suite's shards, ~45 min).
- **Verify** in a project of its own, against a PostgreSQL:

```bash
set -euo pipefail
rm -rf "$SCRATCH/pg-app" && mkdir -p "$SCRATCH/pg-app" && cd "$SCRATCH/pg-app" && npm init -y >/dev/null && \
  npm install "@agboss/core@$RELEASE_VERSION" "@agboss/postgres@$RELEASE_VERSION" && \
  npx agboss-postgres migrate --url "$AGBOSS_POSTGRES_TEST_URL" && \
  npx agboss-postgres migrate --url "$AGBOSS_POSTGRES_TEST_URL" | grep -q "nothing to apply" && \
  node --input-type=module -e 'import("@agboss/postgres").then((m) => console.log(Object.keys(m).length, "exports"))' && \
  npm audit signatures || exit 1
```

- **Expected:** the first migration applies every file (on a fresh database) or nothing, the second
  prints `nothing to apply`; the import lists the stores; signatures and attestations verified.
- Back to a commit pin for development, in a PR: `node scripts/pin-framework.mjs --sha <agboss main sha>`.

## Step 7 — ⚠️ [PUBLIC / IRREVERSIBLE] The next cars

For each of agbossjs/mongodb and agbossjs/redis that has the release path (see the top) and
whose issues are done: Step 6 in its repository — the same blocks with `postgres` replaced by
`mongodb` or `redis` in the `cd "$WORKSPACE_ROOT/postgres"` and `agbossjs/postgres` words, its tag
prefix (`mongodb-v`, `redis-v`) and its own store for the verification. Skip a car that is not ready;
say so in the release notes.

Each of those cars passes the fault-suite gate of Step 3 before its tag, in its own repository
(`npm run test:faults` 3 times cold, all green; #1666 shipped in 0.1.3 because mongodb's scenario 17b
was red intermittently and the release went on). A fault-suite red in any repository, a car's own or
another's, blocks the tag of every car until its root cause is known.

The release PRs of agbossjs/mongodb and agbossjs/redis also drop the `Not published to npm yet` note
from their `README.md` (mongodb: the sentence at the end of the first quote; redis: the line
`> Not published to npm yet: it ships with the 0.1.1 release.`). Nothing is edited by hand:
`drop_unpublished_note` is in Step 6's chain, after `bump_version` and before the pin commit, and
commits the README change on `release/<version>` as its own commit (in postgres, whose README has no
such note, it does nothing). **Expected:** the release PR has a commit for the changelog, one for the
version, one for the README note and the pin commit, and `grep 'Not published to npm yet' README.md`
prints nothing.

## Step 8 — The release notes and the site

- ⚠️ [PUBLIC] A GitHub Release per tag, from the version's `CHANGELOG.md` section:
  `gh release create "v$RELEASE_VERSION" -R agbossjs/agboss --verify-tag --title "AGBoss v$RELEASE_VERSION" --notes-file <the section>`,
  the same with `postgres-v$RELEASE_VERSION` in agbossjs/postgres.
- agbossjs/agboss.dev: its release metadata to the version, in a PR there (its own `release:mode`
  and `verify:release-meta` scripts), merged once npm serves the train.
- agbossjs/agboss-examples: `.agboss-version.json` pinned to `$RELEASE_SHA` (examples step 3), in a
  PR there.

## Rollback — deprecate, never unpublish

`npm unpublish` is not a rollback: within 72 h it breaks every lockfile that already resolved the
version and every car pinned to it; after 72 h npm refuses it, and a version number is never
reusable. Instead:

```bash
set -euo pipefail
# 1. warn every install of the bad version (the message names the fix)
npm deprecate "@agboss/core@$RELEASE_VERSION" "broken: <why>; use <good version>"
npm deprecate "@agboss/cli@$RELEASE_VERSION" "broken: <why>; use <good version>"
npm deprecate "@agboss/postgres@$RELEASE_VERSION" "broken: <why>; use <good version>"
# 2. point `latest` back at the last good version (a first release, as @agboss/postgres 0.1.1, has none: deprecate only)
npm dist-tag add "@agboss/core@<good version>" latest
npm dist-tag add "@agboss/cli@<good version>" latest
# 3. fix forward: the next patch version through this runbook; then lift the deprecation if wanted
npm deprecate "@agboss/core@$RELEASE_VERSION" ""
```

- A car after the core that is broken is deprecated alone; the core stays.
- A core that is broken after a car was published on it: deprecate both, release the fixed core and
  the car again at the next patch version (each car rides on the core of its own version).
- A tag pushed by mistake **before** anything was published: cancel the run
  (`gh run cancel <id> -R <repo>`, or reject the `npm` deployment) and delete the tag
  (`git push origin :refs/tags/<tag> && git tag -d <tag>`).
- A leaked or misused token: revoke it on npmjs.com at once, then check
  `npm view <package> time --json` for versions nobody released.

---

## Examples against the release candidate (every release from `0.1.1`, #489)

The examples live in [`agbossjs/agboss-examples`](https://github.com/agbossjs/agboss-examples), not in this repository (Wiki → ADR-0025-Examples-live-in-agbossjs-agboss-examples): `01`..`07` and [`08-job-scout`](https://github.com/agbossjs/agboss-examples/tree/main/08-job-scout), which left `agbossjs/agboss` in #489. Their CI (`smoke` on every push, `nightly` against the pinned framework commit) runs offline, without models and without any token of this repository; **before every release the maintainer runs every example locally against the release candidate with real models.** Nothing is published until all three steps pass.

1. **Pack the candidate and install it into every example.** `AGBOSS_REPO_DIR` points at a checkout of the release commit of `agbossjs/agboss`:

   ```bash
   set -euo pipefail
   cd "$WORKSPACE_ROOT/agboss-examples" && \
     npm ci && \
     AGBOSS_REPO_DIR="$WORKSPACE_ROOT/agboss" npm run pack:framework && \
     npm run install:packed || exit 1
   ```

2. **Run every example with real models** — `check`, `test`, then `demo:live` where the example has it (`01`, `08`), else its `demo` — with `OPENROUTER_API_KEY` set:

   ```bash
   set -euo pipefail
   test -n "${OPENROUTER_API_KEY:-}"
   cd "$WORKSPACE_ROOT/agboss-examples"
   for example in [0-9][0-9]-*/; do
     (
       cd "$example"
       npm run check && npm test || exit 1
       if node -e 'process.exit(require("./package.json").scripts?.["demo:live"] ? 0 : 1)'; then
         npm run demo:live
       else
         npm run demo
       fi
     )
   done
   npm run install:packed:restore && test -z "$(git status --short | grep -v '/.agents/skills/agboss/')" || exit 1
   ```

   `agboss check` syncs each example's `.agents/skills/agboss/` to the candidate's skills (and makes the
   git-ignored `.claude/skills/agboss` link): those files, and only those, differ after the restore; they are committed with step 3's pin PR.

   - **Expected outcome:** every example, `08-job-scout` included, passes `check`, `test` and its live demo against the packed candidate; `08`'s demo prints a ranked shortlist and its cost report.
   - **Failure / stop condition:** stop if a step is unclear, if an example fails, or if an example passes only offline — fix the framework or the example first, never release around it.

3. **After publishing**, check the examples against the registry (`RELEASE_VERSION` is the version just published, e.g. `0.1.1`) and pin them to the release commit:

   ```bash
   set -euo pipefail
   cd "$WORKSPACE_ROOT/agboss-examples" && \
     AGBOSS_NPM_BEFORE="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
     npm run verify:published -- --live-registry --version "$RELEASE_VERSION" || exit 1
   # then pin .agboss-version.json (frameworkSha) to the release commit — Step 1.2 — in a PR there
   ```

   `AGBOSS_NPM_BEFORE` lets this one install take the release published minutes ago (the policy below).

---

## Dependency installs: lockfiles and the minimum release age (#523)

No install in CI or in a release script takes a dependency version nobody reviewed. A release a few minutes old is what a registry mirror may not have yet (a flaky 404, `@langchain/langgraph-sdk@1.12.9` in #522) and what nobody has looked at yet — the window in which a malicious release is usually caught and pulled. The policy, in `agbossjs/agboss`, `agbossjs/postgres` and `agbossjs/agboss-examples` alike:

- **A lockfile where there is one: `npm ci`.** Every workflow step installs with `npm ci` (`npm --prefix <dir> ci` for a checked-out repository). `npm run check:installs` (in `make check`, so in CI; the same check in the other two repositories) fails on a workflow's `npm install` / `npm i` / `npm add` / `npm update` without `--before`.
- **A minimum release age of 3 days where ranges must be resolved:** a probe project built from the packed tarballs (`npm run check:packed` here; `install:packed`, `install:published`, `verify:package`, `verify:published` in the other two), whose dependencies have no lockfile of their own. The scripts install with `npm install --before=<now − 3 days>`, computed when they run (`scripts/packed/npm-before.mjs` here, `npm-before.mjs` in the scripts of the other two; `check:installs` fails on a script that passes `install` to npm any other way). `@agboss/*` tarballs installed by path are exempt — `--before` filters registry versions, never a file.
- **`npx` only for a package pinned to an exact version** (`npx tsx@4.20.3`); a project's own tool runs from its `node_modules/.bin`. `check:installs` fails on an unpinned `npx` / `npm exec` in a workflow and on any `npx` in a script.
- **`AGBOSS_NPM_BEFORE=<ISO 8601 date>`** overrides the date — only by the maintainer, locally, at release time: to verify the candidate against the very latest dependencies (`AGBOSS_NPM_BEFORE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`, then `npm run check:packed` here, or `install:packed` in agbossjs/agboss-examples), and for the install right after publishing (step 3 above), which must reach a release minutes old. Never in a workflow; a date that does not parse stops the script.

Real-time thresholds go with it (#509, #523): no test asserts a real elapsed duration against a fixed number — it asserts on the `Clock` (a `VirtualClock` it advances) or on the order of events; `npm run check:real-time` (in `make check`) fails on one, and `scripts/flaky-probe.mjs` proves a rewritten test at 50 runs out of 50.

---

The 0.1.0 runbook (the hand-published tarballs of agbossjs/agboss-examples, the site's first
activation) is in the history: `git show v0.1.0:RELEASE_CHECKLIST.md`.
