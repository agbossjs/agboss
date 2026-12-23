# ADR-0038: Approval is a signed ledger bound to the protected surface

Status: accepted (#1467; with #1466, #1468, #1461 and #1485; #1453 decisions 11, 12, 13 and every later
decision that names #1467: 18, 20, 27, 28, 36, 37, 38, 39, 50, 58, 64, 65, 67, 68 and 78). The words are
defined in the [Glossary](Glossary).

## Context

The spec says an agent never approves its own work. Until #1467 nothing made it true: `eval approve` and the
`status` field of a case are as available to a coding agent as to a person, a hand-written case with no
`status` is approved at once, and `reviewed` says the opposite of its name. A red gate could be turned green
without fixing the node: delete the failing case, move it to a lower tier, edit its world, loosen a threshold,
edit a judge's prompt, edit the baseline or a score cache by hand (#1466). Nothing bound the process that
serves users to what the gate checked (#1461), and a lockfile pins the bytes of `@agboss/*` without saying that
npm built them from `agbossjs/*` (#1485). A holdout set that protected CI runs as often as it likes, and
publishes per case, is fitted to by thirty iterations (#1468).

The model has to hold against whoever iterates on a node — a coding agent first of all — and be checked by the
gate itself, offline, with no hosting service, years after a record was made.

## Decision

1. **Everything the gate decides is a protected surface.** Four kinds of item, each with a hash of its meaning,
   not of its file's bytes: a case, a suite policy, a judge, and the project's own policy (`gates.yaml`, the
   signature level required and a digest of the project's files outside its code, tests and suites — decisions
   3, 11, 39 and 113, see "The project policy is a digest of files"). Reformatting, renaming a file or moving a case changes nothing. The
   suite policy holds no set of cases, no case tier and no file path, and the project policy no set of suites:
   a deleted case, suite, judge or baseline is caught as `orphaned` by the ledger and by the base-branch diff,
   so parallel branches still merge (decision 37, #1467 AC12). A code digest is the normalised TypeScript AST
   of the symbol with the closure of the in-project symbols it references (decision 50). The pure digest
   helpers are delivered with #1466 and reused as they are by #863 and #1461 (decision 69).
2. **Derived artifacts are not protected, they are bound.** A baseline and a score cache record the surface
   hashes they were produced from, per section (`core`, `full`); one that does not match is refused. The
   cache directory is banned from git (`[eval.cache-tracked-in-git]`); on a pull request it is restored
   read-only from the protected default branch, signed by the attester, and it is off on `schedule`,
   `release` and every holdout run. A run's result is never evidence because it lies in the repository: the
   gate's own job produces it (decision 26).
3. **`approved` is derived, not stored.** An item is approved when the ledger holds a valid record over its
   current surface hash. An edit makes it stale by itself; a removed approved item with no retirement record is
   `orphaned`. The state `reviewed` is gone.
4. **The ledger is a chain per item, and a branch only appends** (decision 13). An entry names the entries of
   the same item it replaces (`previousRecordIds`); only the head counts, so a case put back to a content it
   once had is stale. A line of the base ledger that a branch lacks fails the gate. Different items merge as a
   union of lines with no new signature; two branches that signed one item leave a fork, closed by one entry
   naming both heads. An honest revert is not free: it is stale until a person signs it. A case's and a suite
   policy's entry also records the `nodes` it ran when it was signed (#1589), beside its `cohorts`: the scope of
   an intent change is checked against that base record — never against the candidate's own `target` or `start`
   — and a record signed before `0.1.4` is resolved from the base's source read as text, or fails closed. The
   record id does not hash `nodes`, so no earlier id moves.
   The order of an intent change and the records under it (#1590) is read from the ledger itself: the earliest valid
   signature of the cited intent change sits in a strictly earlier batch than the record and carries a signed
   timestamp not later than the record's — never from git commit dates, which a rebase moves.
5. **One touch signs a batch.** A hardware key with a touch gives one signature per touch, so the ledger unit
   is one batch record per JSONL line, with one SSHSIG over its canonical payload; one touch signs 1 or 800
   items (decision 38). Before signing the approver is shown each distinct change once, with its count, and
   the queue says how many items wait and since when (decision 20). Records say whether a change is
   structural or calibration (a signature and a reason) or semantic (a signature and an approved intent
   change, #1449), and whether the item is an invariant, so an item cannot be untagged to loosen it
   (decisions 27 and 40).
6. **Signatures are domain-separated and verified by us.** Every payload binds `registryGenesisHash`, and each
   role has its own SSHSIG namespace: `agboss.approval.v1`, `agboss.signers.v1`,
   `agboss.build-attestation.v1`, `agboss.eval-cache.v1`, `agboss.holdout.v1`. Under a hardware-key policy the
   verifier asserts the FIDO2 user-presence bit, which rejects keys made with `no-touch-required`. Verification
   is pure TypeScript on `node:crypto` (SSHSIG v1, Ed25519 and ECDSA P-256, the `sk-` key types): it never
   shells out to `ssh-keygen`, which is missing in slim, Alpine and distroless images and on older Windows. It is
   tested against signatures OpenSSH itself makes. Only signing calls `ssh-keygen`, probing the OpenSSH that
   has FIDO2 support (decisions 50 and 58).
7. **The signature level is a line of the protected policy:** a hardware key with a touch (an agent in a shell
   cannot sign); a software key, accepted with a warning that says it does not protect against an agent that
   can read it; none, only until the project has its first baseline (Day 0). Policy and ledger protection
   switch on whenever a baseline exists on the base or the current branch, or a registry or a pinned root is
   present; introducing the first baseline needs initialised signing (decision 39).
8. **The signers' registry is a chain in the repository with a root pinned outside it.** It is appended to
   only, and every record after the first is signed by an approver it already holds. A record names the
   signer, the key, the kind of signer and a role: an `approver`; a `custodian` (holdout, #1468); an `attester`,
   CI's key, permitted only to sign build attestations and protected-branch eval caches, never approvals,
   policies or signers. The first record's `registryGenesisHash` is pinned in CI and deployment config, with an
   `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>` (the sequence and the hash of its record, one value so they cannot be pinned apart), which blocks a rollback and a fork (CI requires both; a retired key can otherwise extend a forked chain to the pinned length). With `--base`, the base branch's registry must be a prefix of the branch's. Without CI the pin is a file in the
   operating system's config directory, keyed by the realpath of the git common directory (one for every
   worktree), advancing monotonically; with neither, a local check warns and CI fails closed. The registry is
   strictly linear: no union merge, the second pull request rebases and signs again (decision 50).
   **The hardware ratchet lives in the chain** (decision 97). A registry whose first key is a hardware key, or one
   that gets a `require-hardware` record (signed by a hardware approver with the touch, once no software approver
   is active, pinning the ledger's batches at that moment as `ledgerCutoffDigest`), asks the touch of a hardware
   key for every later record and every later batch of `approvals.jsonl`, and refuses a software approver added
   after it. `gates.yaml` can raise this level, never lower it: a pull request that sets `signing.mode: none` or
   `ssh-key` changes nothing the verifier reads. Going back is a registry record signed with the touch, or
   `agboss signers reset` with a new hardware genesis and a new `AGBOSS_SIGNERS_ROOT`; an old software key is no
   way round.
9. **Retiring and revoking a signer differ** (decision 38). `retire` is a rotation of an uncompromised key: it
   pins `ledgerCutoffDigest`, so lines the key signs later are refused, while its earlier approvals and
   attestations stay valid on restart. `revoke` is for a compromised key: it pins a `ledgerCutoffDigest` too — for
   the revoked key and, in `coRevokedCutoffs`, for each key it revokes with it — so a batch the key signs after the
   record, whatever date it carries and whichever honest head it names as the one it replaces, is refused before
   the chains are read (`eval.approval-signer-revoked`); a revocation that pins no cutoff refuses every batch of
   its key. What the key signed before the cutoff stays in the chains, and its active heads turn stale, so a live
   approver can supersede them without rewriting history. A revocation also rejects the key's attestations and
   must co-revoke or reaffirm every active signer the key added. The window in which a retired attester can
   backdate an attestation (its declared registry sequence may be any between its addition and its retirement)
   is open only to someone who holds the old key; a key that may have leaked is therefore revoked, never retired,
   and the minimum sequence raised (decision 106).
10. **The policy is protected and a baseline is a ratchet** (decisions 11 and 12). A baseline that got
    stricter than on its base branch passes with no signature; one that got weaker is a signed item.
    Unsigned `--save-baseline` passes only with no worsening of a discrete metric and continuous metrics within
    `ratchetNoiseFloor` of the last signed anchor over the cases both share (default `3%` cost, `3%` tokens,
    `15%` latency), so drift cannot compound across pull requests; the Pareto tolerances of a pull request
    never allow it. A time-boxed loosening is an active ledger waiver with the pre-loosening metric, checked
    on every later run until restored or superseded (decision 40).
11. **What runs is what was checked** (#1461). `build` writes one manifest, `agboss.manifest.json`: per-node
    source digests, the file inventory and its digest, per-profile runtime configuration, model identity (a
    pinned, observed or alias snapshot per model slot and fallback hop), prompt identity, and `packageProvenance`.
    The gate attests every profile it evaluates with the attester's key; start verifies, offline and in pure
    `node:crypto`. Where `AGBOSS_SIGNERS_ROOT` is set, a missing manifest or an unattested active profile fails
    closed (so does a composite profile such as `prod,debug` unless that exact combination is attested). One
    override variable with a reason permits an unattested start or a model-snapshot mismatch, and the reason
    is in the start log, health, a metric and every record (decisions 28, 39, 63 and 67). The manifest's
    format has its own page of reference; this record owns what an attestation means.
12. **The framework's own supply chain is verified, not signed by us** (#1485, decision 64). In `gate run protected` and `gate run release`, after `gate check` and before tests and evals, every `@agboss/*` package in the
    lockfile is checked against Sigstore SLSA provenance for its canonical `agbossjs/*` repository and
    workflow, in the CLI package only; the result is sealed into `packageProvenance`. The project's
    attester never signs a framework release. Missing or mismatched provenance fails with exit 7; a signed
    override in `gates.yaml` covers an air-gapped mirror and is recorded as `overridden`. `check`, `gate check` and start make no network call.
13. **The holdout is in custody** (#1468). Its content lives outside the working tree under an immutable,
    versioned `holdoutReference` pinned per suite; protected CI and a custodian with a hardware key read it,
    and pull request CI never mounts its credentials or runs pull request code beside it. Only the gap and the
    verdict leave, never a result per case. It runs only on `release` and `schedule` gates, inside a query
    budget; the budget, the burn log, the gap and the judge hash live in an external holdout state store signed
    under `agboss.holdout.v1`, outside git, so an agent cannot reset or mine them (decisions 29 and 40). Every
    change of the set publishes a new reference signed by the custodian before the merge; blind migrations that
    keep an approval are gone. A case opened to debug is burned and a replacement is owed.
14. **Text from production is data.** The commands that read history print structure by default and free text
    only on an explicit flag, inside a marked envelope naming its origin (decision 18).
15. **Hardware-signing commands refuse where nobody can touch the key.** `eval approve`, `eval deprecate`, the
    `signers` and `holdout` commands exit 2 with `usage.human-touch-required` in a non-interactive shell and
    print the exact command a person runs (decision 78). `signers init` signs an existing `gates.yaml` so the
    gate is green on Day 1 (decision 68).
16. **Not decided here:** a finding lifecycle on the ledger (a failure fingerprint that suppresses red cases).
    A signed intent change makes the case green again, which is cleaner; it is revisited in 0.1.3 only if
    real use needs it (decision 65).

### What an agent can do

An agent, or a trace that talked an agent into something, can edit code and read the secrets of its own
environment. It cannot sign (no hardware key to touch), cannot add itself or replace the registry (the pin
is outside the repository), cannot read the holdout or attest a build (the attester's key and the
holdout credentials are CI's, on protected refs). The envelope around text from production lowers the chance
that a trace talks an agent into acting; these bounds are what holds.

### What is assumed of CI

The attestation and the holdout are safe only where a pull request can neither change the workflow that runs
them nor read their secrets: protected refs and protected environments. A pull request's own run proves
nothing about them. The CI templates (#1003) set this up, and the gate itself runs from a trusted checkout
of the base branch with the pull request read as data (see below). An attester's key is a long-lived secret of CI:
whoever reads it can attest a build. A workflow's own identity with no stored secret is the stronger form; the
registry's format names the kind of signer and leaves room for it.

### The gate runs from a trusted checkout (decision of 2026-12-04, #1467)

A pull request's own tree must not run before the verifier. If CI installs the pull request and runs the gate
from it, an install script, a `node_modules/.bin/git` that shadows `git`, or a patched `@agboss/core` the CLI
loads executes first and can tell the verifier whatever it likes; every check below would then be a check
the pull request makes of itself. **The gate runs from a trusted checkout of the base branch, with its own
dependency install; the pull request's tree is read only as data.**

- **Two checkouts.** The base branch is checked out as the workspace (trusted): `npm ci --ignore-scripts` runs
  there and only there, and `agboss gate check|run <trigger> --pr <dir> [--base <ref>]` runs from it. The pull
  request is checked out in `<dir>` (`./pr`) and is never installed by the trusted step. The template
  `agboss create` writes (`.github/workflows/agboss-gate.yml`) does exactly this.
- **Read, never run.** With `--pr` the CLI imports, requires and executes nothing from the tree: it reads files
  and asks git (`ls-files`, `show`, `rev-parse`, `cat-file`) through the one absolute `git` the trust code uses —
  found on a `PATH` without relative entries, without `node_modules/.bin` and now without any folder of the
  pull request's tree, with `GIT_*` removed, `core.fsmonitor=false` and `core.hooksPath` off (decisions 93, 97
  and 111). No call of the CLI looks `git` up by name any more.
- **Fail closed.** A request to load code from the tree is `gate.pr-code-refused` (exit 7): `--application` with
  `--pr`, a CLI or entry script that is itself loaded from inside the tree, `NODE_OPTIONS` or `NODE_PATH`
  reaching it, a `--pr` that is not a folder.
- **What runs under `--pr`, as data:** the registry against its pin and the base branch's, the ledger against the
  registry and the base branch's (every fork of every item, a baseline's waivers included), the project's own
  policy (a digest of files) against its approval, the test-presence check (source read by the TypeScript parser,
  nothing executed) and **every approval of a case, a suite's policy and a judge, against the source digest it
  signed** (next section: the suites' TypeScript is read as text, their data files as bytes). **What does not, and is
  named** in `result.deferred` and as `[gate.stage-deferred]`, never passed: the stages that load or run the pull
  request's code — `language`, `compatibility`, `tests`, `build` and `attest`, the environment checks, the
  freshness of the cassettes' DTOs, the model checks — and the part of a surface that only a loaded application
  has: the model identity a judge's profile resolves and the prompt variables a workflow hands it. Those run in the
  pull request's own checkout, and authoritatively on `protected` and `release` after a person reviewed the code.
- **Ordering.** Step 1, `gate run --pr`, finishes before any code of the pull request runs and its exit code is
  final. Step 2 installs the pull request (`npm ci`) and runs its own stages in `./pr` (`agboss gate run`, the
  project's `tests.command`). Step 2 holds no secret: the attester's and the holdout's credentials are only on
  `protected` and `release`, never on the pull request's job.

**The residual boundary.** The pull request's own run executes untrusted code — its install scripts, its tests,
its build, its application and its eval suites. It can fail the job, and it can lie about what it alone
produces: the verdict of the language check, the tests and the build run there is only as good as that code. It
cannot change step 1: the trust checks completed in another process, from a tree it never touched, before it
started. One gap remains and is not hidden: the workflow file itself comes from the pull request on a
`pull_request` event, so a pull request that edits it is stopped only by a required workflow or a ruleset on the
base branch, which this record requires (see "The workflow file is the base branch's" below) and `.github/**`
being in the signed project policy cannot enforce alone, because the check that reads it is the thing the edit
would remove. What the pull request's own run decides — the language check, the tests, the build, the surface
hash from the loaded suites — is the part left to `protected` and `release`.

### The second hash: a static source digest (decision 117, #1467)

The approval of a case, a suite's policy or a judge binds **two hashes**: the surface hash (what the loaded suite
says, `surfaceHash`) and a **source digest** (`sourceDigest`), the digest of the TypeScript source of the item.
Both are in the signed entry and in the record id; an approval of those three kinds with no `sourceDigest` is stale
at once; `project-policy`, an intent change and a baseline's waiver are data already and have none. `eval review`,
`eval approve` and the full `gate check` hold an item to both (`eval.approval-stale`, "its source code changed");
`gate check --pr` computes only the source digest, because it needs no module of the tree, and compares it with
the active head. `eval approve` signs both; an item whose code is outside the declarative subset (below) is signed
all the same and is deferred under `--pr`, where only the protected gate holds it.

The digest is the normalized text (decision 80: no formatting, comment, type or file path) of the item and of
the closure of what it refers to, from the shared analyzer (#997), plus the bytes of the data files it names:

1. **Components are opaque.** A reference to a component class other than `@EvalSuite` and `@Injectable` (an
   `@Agent`, `@Workflow`, `@Tool`, a `@Judge`, a channel…) is the marker `component:<Decorator>:<Class>`; its
   body, its helpers and its file's top-level code are not part of the digest. A fix in the code under test —
   what a pull request in `src/` is for — re-signs no suite. A stub (`@Injectable`), a plain class, a function, a
   constant or a helper in any file, a barrel's re-export and the top-level code of every file the digest reads
   are followed in full. A component is a name and nothing more: a bare class in a slot (`start`, `agent`, `target`,
   `tool`, `judges`…) of the options of an `@EvalSuite` or `@Judge` decorator or of a case in them — by the place in the
   tree, not the property's name: an `agent:` of any other object is no slot — as an argument of a framework helper
   (`toolCall(Tool, …)`) in such a place, or in a type; `Tool.validate(x)`,
   `Agent.EXPECTED` or `new Agent()` in a case, a judge or a suite's policy uses what the digest does not hold, and
   is incomplete.
   **A file that enters a closure enters whole.** Everything a file does when it loads is part of it, not only the
   declarations that are reached: a variable's initialiser, a class with a decorator, a static block or a computed
   member, an enum's initialiser, a namespace's body, and every module it loads (`export … from`, `export *`, a bare
   import, an import none of whose names is used as a value). `process.exit(0)` or `import "./evil.js"` in the
   suite's file or in a helper changes every item that reads it. The `@EvalSuite` classes of the suite files (each its
   own items) are the one thing left out of a file's sweep; an `@EvalSuite` class in any other file is a problem and is
   swept like any code.
2. **Granularity.** A suite's policy is the class and every field of its decorator but `cases` and `casesFrom`,
   with the digests of its cassettes (`absent` while one is not recorded). A case written out in the source
   (`{ name: "…", … }` or `evalCase({ name: "…", … })`, no spread, no computed name) has a digest of its own, so a
   case added on a branch, or two branches that add different cases, change no other item (#1467 AC12). Any other
   `cases` (a call, a spread, a name that is no literal, two of one name) is **dynamic**: every case of the suite
   gets the digest of the whole class, and a change to the function that builds them, in any file, is caught.
   There is no interpreter. A dataset (`casesFrom`, a literal path, JSONL or YAML) is data: each record is a case with
   a digest of its own (its canonical JSON, the files it names with `fileFrom`, the suite's cassettes), so the file's
   path and the order of its rows change nothing, and a row added on a branch changes no other item (#888, #1466 AC2).
3. **Judges** are found statically as the `@Judge` classes the suites' closures reach: the class with its closure,
   the prompt files its `prompt` names (paths and `inline(…)` texts; anything else is incomplete) and
   `judges/<judge>.fixtures.jsonl` (`absent`, or two suites with different files: a conflict).
4. **Datasets** (`casesFrom`, #888) are data and are to be digested record by record; until #888 lands a suite
   that names one is incomplete and fails closed.
5. **Suite files are one strict shape.** The loader imports every `eval-suites/*.eval-suite.(ts|mts|js|mjs)` and
   takes each exported value that is a suite; the analyzer reads the decorated classes it finds. A file the two read
   differently is code nobody digested, so a suite file is TypeScript (`.js` and `.mjs` are incomplete), has at least
   one `@EvalSuite` class, every suite class is exported where it is declared (the `export` is part of the policy
   text), and nothing else is exported: no `export const`, no re-export, no `export *`, no `export default <expression>`
   (types are fine). `EvalSuite(…)` called as a function, or taken by another name, is refused: it makes a class the
   analyzer does not see.
6. **What the compiler and the runtime may resolve differently is not vouched for.** The digest follows an import as
   the compiler does (the `types` condition, `paths`, `.js` → `.ts`); the runtime resolves with its own. A closure
   whose file has a `package.json` of its own under the project's root, a `#` import through an `imports` map that
   has a condition other than `default`, `import`, `node` and `require`, a bare specifier that lands in the project's own source, a
   `./x.js` that stands beside the `x.ts` it resolves to, a `./x.js` that is JavaScript only, or a URL specifier, is
   incomplete. A path import that leaves the project's root is incomplete too (a project's suites
   import what they need from inside it, or by a package name). A `tsconfig.json` that sets `paths`, `baseUrl`,
   `moduleSuffixes`, `customConditions` or `rootDirs` is incomplete: the runtime is not assumed to resolve as it says.
7. **The narrow declarative subset (decision 125).** The guarantee of `--pr` holds only for an item whose whole closure
   is written in a positive grammar; there is no list of what is forbidden, so a new way to reach a file, the network
   or code made of a string needs no new rule: a node that is not listed is outside. The grammar accepts literals
   (strings, numbers, booleans, `null`, templates with no tag, regular expressions), object and array literals with
   written, non-reflective keys, `const`/`let`, `if`, `return`, `throw`, arrow functions and function declarations whose
   bodies are made of the same, classes with methods (no static block, no computed member, a decorator only
   `@EvalSuite`, `@Judge` or `@Injectable` of the framework with an object literal), references to own declarations,
   parameters and `this`, property reads by a written name (never `constructor`, `__proto__`, `prototype`), an index by a
   written number, operators that assign nothing, and calls only to own functions, to the framework's builders and to pure
   methods (`map`, `filter`, `join`, `includes`, `startsWith`, `test`…) of a receiver the checker proves is a built-in (a
   string, a number, an array, a `Map`, a `Set`, a `RegExp`). No namespace import (`import * as x`), no destructuring
   declaration, and a project whose `tsconfig.json` sets `emitDecoratorMetadata` has the type annotations of its decorated
   classes as run-time values, so those items are outside. Of the globals only `undefined`, `NaN`, `Infinity`, `JSON.stringify/parse`,
   `Math`, `Number`, `String`, `Boolean`, `Array.isArray/from/of`, `Object.keys/values/entries/fromEntries/freeze` and
   `new Map/Set/Error` are in. From outside the project only the framework's pure values may be imported, by named imports from `@agboss/core`,
   `@agboss/core/eval` and `@agboss/core/dto` (never `/internal`): the builders of
   `@agboss/core/eval` (`evalCase`, `turn`, `variant`, `toolCall`, `toolInvariant`, `answerPause`, …), the decorators and
   `JudgeVerdict`, and the DTO classes of `@agboss/core/dto` as names; a callee is a plain identifier or `ns.name`, never a call. Everything else —
   a loop, an assignment, `try`, `switch`, a generator, `await import`, `import.meta`, `with`, an enum, a namespace, a
   tagged template, an element access with a computed key, any other global, a Node built-in or a package — is a node kind
   outside the subset. The walk names the kind and the place of each (`PropertyAccessExpression at src/x.ts:3:9: …`).
   **An item outside the subset is deferred, not failed.** Its digest is computed all the same; `gate check --pr`
   does not hold it to a changed source digest, lists it (`result.deferredItems`, a `[eval.item-deferred]` warning with
   the reason) and exits 0 if nothing else is wrong. The protected and release gates, and `eval review`, hold it to both
   hashes as before, after the human review that a pull request is for. An item whose approved source changed and is now
   outside the subset is listed first as `[eval.approved-source-left-subset]`: not a pass and not a fail, the one a
   reviewer must read. Deferral waives only "the digest vouches for the behaviour": an unsigned, orphaned, forked,
   signature or revoked finding of a deferred item still fails (exit 7).
8. **Fail closed.** The analyzer reads data files only if they are regular files inside the project (no symbolic
   link, no path out of it), with the compiler options of the project's own `tsconfig.json` (none above the checkout
   is searched; none at the root is incomplete). A syntax error in a file it reads, a dynamic `import()` or
   `require()` with a computed argument, a suite or judge whose name is no literal, two suites or two judges of one
   name, more than 500 suite files, 5000 cases of a suite or 3000 files in the closures, and a tree the analyzer
   cannot get through (nested past what it can walk) are problems (`eval.source-digest-incomplete`, exit 7), never a
   quiet digest and never a crash. A `package.json` of its own, an `imports` map with a condition other than
   `default`, `import`, `node`, `require`, a bare specifier that lands in the project's own source, a JavaScript file
   beside the TypeScript, a URL or a path that leaves the root, a dynamic `import()` or `require()` with a computed
   argument are not vouched for either, and make the items that read them deferred (rule 7); a `tsconfig.json` that
   sets `paths`, `baseUrl`, `moduleSuffixes`, `customConditions` or `rootDirs` is a problem.

**The boundary, honestly.** `gate check --pr` guarantees, with none of the pull request's code run, that every suite, case,
judge, prompt file, fixtures file, cassette, the project policy, the registry and the ledger are as they were signed. A
component of the system under test is a name in these digests (a surface names a component by its class id alone, so a fix
in `src/` re-signs nothing), so a deliberate backdoor or a prototype patch inside `src/` — which runs in the same Node
process as the suites — is held by the mandatory human code review and branch protection before `protected` and `release`,
whose secrets (the attester's, the holdout's) never reach a pull request's job. Judges are not isolated from the code under
test in a separate process in 0.1.2.

**Every suite in the scanned folders is approved.** The gate reads every `eval-suites/*.eval-suite.ts` of the application's
folder and of the project's root, whatever its `start`: a suite of another application that shares the folder needs its
approvals as well, and a case or a suite that is not signed is a draft only until the project has a baseline.

What the source digest cannot see is what only running finds: the surface hash still holds a suite to what the
loaded suite resolves, and a suite whose cases the ledger does not name (a dynamic suite's new case) is a draft only
a stage that loads the suites can find. A suite of another application in the application's folder is read too and
needs its approvals as well.

### The workflow file is the base branch's (#1003)

GitHub runs the workflow file of the pull request on a `pull_request` event, so a pull request can remove step 1.
`on: pull_request` stays in the template (not `pull_request_target`, whose "pwn request" risk is worse), and the
repository must make the gate a check the pull request cannot edit away, at one of two levels:

1. **Recommended (an organisation, Enterprise):** a **ruleset with a required workflow** (`Require workflows to
   pass before merging`) from the base branch or a central repository: an edit of `.github/workflows/agboss-gate.yml`
   in the pull request cannot remove step 1.
2. **Minimum (any repository):** branch protection or a ruleset on the base branch with **`Require status checks:
   agboss gate`**, **`Require a pull request before merging`** and no direct pushes, plus **CODEOWNERS on
   `.github/**`** with **`Require review from Code Owners`**.

Both levels also need what "What is assumed of CI" says: `protected` and `release` run only on protected branches and
tags, with protected environments for the attester's and the holdout's secrets.

### The project policy is a digest of files (decision 113, #1466)

The first design read the test runner's config, the `package.json` scripts and the `tsconfig` and followed
what they load. It is removed. A static reader of JavaScript is incomplete by construction (a computed
`require`, an alias, a re-export, `tsconfig` `paths`, a workspace package, `setupFiles`, a script that calls a
script, a CI workflow) and every hole it left was one more parser to grow. Three designs were weighed:

- **(A) a fail-closed digest of the project's files — chosen.** About sixty lines, no JavaScript is parsed. By
  default the policy covers every file of the project except a fixed set, so `gates.yaml`, `vitest.config.*`,
  `vite.config.*`, `tsconfig*.json`, `eslint.config.*`, `package.json`, the lockfile, `scripts/**`, `.github/**`
  and any config file added later are in without anything knowing they matter.
- **(B) forbid a user's `vitest` / `vite` config and generate it** — rejected: it breaks real projects (plugins,
  aliases, database containers, monorepos).
- **(C) trace by loading the config** — rejected: it runs the pull request's untrusted code before it is
  verified.
- **A static JavaScript parser** (the former `runner-config-*`) — rejected for the reasons above and deleted.

The files are those `git ls-files --cached --others --exclude-standard` lists (so a new untracked
`vitest.config.mts` or `.npmrc` is covered), run with an absolute `git` found on a `PATH` without
`node_modules/.bin` and relative entries, `GIT_*` removed from the environment, `core.fsmonitor=false` and
`core.hooksPath` off (decision 111: an installed package must not be able to stand in for `git`). Outside git
the same exclusions apply to a recursive walk. A symbolic link, an entry that is neither file nor folder, a
`.gitignore`d list git cannot give and a tracked file inside install or build output (`node_modules` at any
depth, `.agboss/`, the build's output folder, `coverage/`: a run could load it) are a `SurfaceError`, never
skipped.

Left out by default: `src/**`, `tests/**` (checked by `agboss check`, the tests command and the other gates);
`eval-suites/**`, `signers.jsonl`, `eval/approvals.jsonl`, `eval/labels/**` and the paths of `--ledger`,
`--signers` and `--baseline-dir` (protected another way, and a hash of them inside the policy would be a cycle);
`.git/**`, `node_modules/**`, `.agboss/**`, `build.outputDirectory` (default `dist/**`), `coverage/**`, `.env`,
`.env.local`, `.env.*.local`, `__cassettes__/**`, `**/*.cassette.json`, `**/*.tool-cassette.json`.

A project adjusts the set in `gates.yaml` with `policy: { exclude?: string[], include?: string[] }` (patterns of
names, `*` and `**` only; any other pattern is refused). `gates.yaml` and `gates.yml` can never be excluded, and
any change of `policy.*` is a change of the project policy and needs its signature. The surface's parts are
`policy` (the parsed `gates.yaml`), `signature` and one `file:<POSIX path>` part per file with the sha256 of its
raw bytes (no normalisation; CRLF churn is `.gitattributes`' job), so `agboss eval review` and `agboss eval surfaces --policy`
show the exact paths that changed. The runtime `compilerOptions` stay a separate digest for the build manifest
and the cache key (#863, #1461).

**The residual boundary:** code inside `src/**` and `tests/**` is not part of the project policy by default,
with one exception: runner, bundler, linter and compiler configs (`vitest.config.*`, `vitest.workspace.*`,
`vite.config.*`, `eslint.config.*`, `tsconfig*.json`) are in wherever they are and `policy.exclude` cannot take
them out. A helper the runner loads (`setupFiles`, `globalSetup`) must live outside `tests/`, or be named in a
signed `policy.include` (`include: ['tests/setup.ts']`); no config is parsed to find them, so
`agboss eval surfaces --policy` and `agboss gate check` print a warning naming this boundary while a runner
config exists and the project has no `policy.include`.

**Out-of-root references.** Nothing is parsed to find what a config reaches above the project (a tsconfig
`extends: "../tsconfig.base.json"`, a root `package.json`, lockfile or `.npmrc`). Inside git, every file
directly in each folder from the project's parent up to the git top-level (not deeper) is in the area, as
`file:../x`, with the same fail-closed rules (a link is refused). Outside git the scan stops at the project root.

**Secrets and options.** A tracked `.env`, `.env.local` or `.env.*.local` fails closed (a leak and a policy
input at once); an untracked one is left out. No command option excludes anything: `--ledger`, `--signers` and
`--baseline-dir` do not take a path out of the area. Only the default locations are excluded; a non-default
one is declared in the signed `policy.exclude`, which refuses any pattern that takes out `gates.yaml`, `.github`,
`scripts`, `package.json` or a lockfile (so `**` and `*` are refused).

### What each part does not protect

- The ledger does not rest on branch protection or CODEOWNERS; they may be added, the guarantee does not need
  them. A software key does not protect against an agent that can read it.
- A registry whose root is pinned nowhere cannot be told from one rewritten whole; the gate says the pin is
  missing.
- The local pin (`$XDG_CONFIG_HOME/agboss/pins/`) lives in the space of the same operating-system user as a
  local coding agent, which can delete or overwrite it: it guards against accidental drift only. What cannot
  be replaced is the external CI pin, `AGBOSS_SIGNERS_ROOT` with `AGBOSS_SIGNERS_CHECKPOINT`, which the
  agent cannot reach.
- The check that a terminal is attached (`usage.human-touch-required`) is a UX guard against hanging CI and
  headless agents, not a proof of presence: a local agent can allocate a pty (`script`, `node-pty`). The
  guarantee is the physical key, which a process cannot use without a touch, and the check of the
  user-presence bit (`0x01`) against the signed registry.
- OpenSSH SSHSIG with an `sk-*` key carries no X.509 device attestation, so an offline verifier cannot tell a
  physical YubiKey from a software FIDO2 emulator that sets the user-presence bit. That a key is hardware rests
  on the approver who checks where a public key comes from at `signers init` and at every `signers add`.
- A function written inline in a case or a suite (`customRelation`, `beforeAttempt` / `afterAttempt`, an
  invariant) is hashed by its own source, and one that reads a name from outside itself, or is native or bound,
  is refused (`eval.surface-uncanonical`). The values such a function closes over are not part of the surface:
  write inline predicates and hooks self-contained, or pass values through `given` / `expected`. A digest that
  follows the closure is left to a later release.
- The source digest is the TypeScript text and the data files a pull request's checkout holds; it is no proof of
  what the code does when it runs. A component's own code is opaque to it by design (a bug fix in an `@Agent` asks
  for no signature of a suite), so a change that makes the code under test cheat is for the code review and for the
  stages that run it on `protected` and `release`; a suite whose cases the ledger does not name (a dynamic suite's
  new case) is a draft only a stage that loads the suites can find; a suite of another application in the
  application's folder is read as this one's.
- No protection against the custodian, and no secrecy of production data: the PII rules apply to a holdout
  case as to any other.
- No reproducible build of `node_modules`: the lockfile's digest stands for it, and `@agboss/*` provenance
  covers only the framework's own packages in 0.1.2.
- The surface hash decides nothing about whether a change is right: it makes every change visible and
  attributable.

## Consequences

- A coding agent that rewrites expectations and runs `eval approve` signs nothing; the gate reports the
  changed items as stale and does not pass. A reviewer signs the same items with one touch.
- A project with a single approver cannot recover from a lost hardware key; it is told so when it turns
  signing on. With two, one signs the removal and the addition of a key.
- An honest revert, a migration and a recalibrated judge each need a signature; the cost is a ledger format,
  canonicalisation, code digests, a key registry and one more setup step (the pin).
- The verification code is ours to keep for years, with a format version in the canonical form. Every known
  way around a gate is a test in which the gate must not pass, and a way found later is added to the list.
- The framework can stop a rollout: an emergency fix that skipped CI needs the recorded override.
- The names of the codes and files in the issues are provisional until example code is agreed.
