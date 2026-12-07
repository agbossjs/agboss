# ADR-0039: Three layers — the language, compatibility and the project gate

Status: accepted (#1464). Part of #1454 (the language); decisions 16, 26, 43, 49, 58, 67 and 74 of #1453.

## Context

`agboss check` answered one question: is this program correct? Its verdict was already a mix. `--strict`
turned warnings into errors in a script an agent can edit, `--models` asked providers over the network,
`--cassettes` and `--federation` read the repository and other builds, the environment check read
`process.env`, and the report named which variables the process set. The same source gave a different
answer on a laptop and in CI. The checks planned for 0.1.2 — a component has a test, an eval expectation
cites an intent, a signature is current, a resume is compatible with the deployed build — would have joined
the same command, and a green `check` would have meant "it compiles" in one project and "it compiles, is
tested, signed and compatible" in another.

## Decision

1. **Three layers, each defined by what it reads.**
   - **The language — `agboss check`.** A pure function of the source: the same verdict on every machine,
     with no git, no network, no `process.env`, no `.env`, no other build. It reports errors and warnings
     and fails (exit 3) on errors only. `agboss dev` and an editor run this layer. A project cannot switch a
     rule off or relax one, and there is no `--strict`.
   - **Compatibility — `agboss check --against <snapshots>`.** The source and the `describe --json`
     snapshots of other builds: a neighbour's, or the live ones exported from the application's store. The
     snapshots are files; the check opens no store and no network. It fails with exit 6.
   - **The project — `agboss gate`.** What the repository, git and the process say, by the policy of the
     project. `agboss gate check <trigger>` is `$0`, offline, runs no test and no eval; `agboss gate run
     <trigger>` is the single CI entry point that runs every stage the trigger declares. It fails with exit 7.
2. **One exit-code table**, so CI tells from the code alone which layer failed: `0` ok · `1` internal ·
   `2` usage · `3` language · `4` conflict (a scaffold would overwrite a file) · `5` quality regression ·
   `6` compatibility · `7` project gate · `8` eval blocked. Inside `gate run` each stage keeps its layer's code
   and stops the run at once: `3` → `6` → `7` → `5` / `8` → `7`.
3. **Every rule code has exactly one layer.** `agboss explain <code>` and `agboss explain --list --json`
   print the layer and the exit code of a command that fails on it. Assembly and check rules are the
   language's; `federation.*` are compatibility's; `vcr.*`, `environment.*`, `skills.*`, the model codes that
   come from what a provider lists, `gates.*` and `gate.*` are the project gate's; the error a running
   application throws belongs to `runtime` and ends no command.
4. **Strictness is a line of the gate's policy, not a flag.** Warnings stay in the language (it has two
   grades: advice from the source alone, and rules). Whether a warning fails the project is
   `language: { warnings: error }` (and `compatibility: { warnings: error }`) in `gates.yaml`; `gate run`
   then ends with exit 7 on one warning. The language's own verdict never moves. A warning a guarantee
   rests on becomes an error in the language itself (#1455).
5. **The policy is one file of gates by trigger** — `gates.yaml` at the project's root: the project-wide lines
   (`language`, `compatibility`, `tests`, `build`, `eval`, `cassettes`, `skills`, `signing`, `models`,
   `supplyChain`) and `gates:` for the four triggers `pull-request`, `protected`, `release` and `schedule`.
   A trigger declares what must hold and its limit in spend and in tokens. A project with no `gates.yaml` is
   ungated: `gate check` has nothing to read and `gate run` has nothing to run. An unknown key is an error
   (`gates.invalid`, exit 7): a misspelt line is never a line that quietly does nothing.
6. **The form holds what later waves add.** A check the gate learns is one line in the list of gate checks
   (`GATE_CHECKS`) and one line of the policy it reads; a stage of `gate run` is one entry in the order below.
   The policy parses every line named in #1453 today, so a file written now stays valid. A stage the CLI does
   not run yet is named, never silently passed: `gate run` lists it in `result.pending` and as an envelope
   warning `[gate.stage-pending]`.

| Stage of `gate run` | Layer / exit | Wave |
| --- | --- | --- |
| `check` (language; a warning promoted by the policy is `7`) | `3` / `7` | 1a |
| `check --against` | `6` | 5 (#1465) |
| `gate check` (environment; cassettes where `cassettes:` is declared; `--models` opt-in) | `7` | 1a |
| `supply-chain` on `protected` / `release` | `7` | 3 (#1485) |
| `tests.command` | `7` | 1b (#997) |
| `eval` (`eval run --all`'s machinery on the policy's suites, mode and limits; the hidden set's seam, #1468) | `5` / `8` | 2–4 (#864, #1464) |
| `build` and `attest` on `protected` / `release` | `7` | 3 (#1461) |

## What reads what

| | source | process env and `.env` | repository, git | other builds' snapshots | network |
| --- | --- | --- | --- | --- | --- |
| `agboss check` | yes | no | no | no | no |
| `agboss check --against` | yes | no | no | files | no |
| `agboss gate check` | yes | yes | yes | no | only with `--models` |
| `agboss gate run` | yes | yes | yes | files | per stage |

The project skills' sync and the types are written only by `agboss check --sync-only` (and `postinstall`),
never as a side effect of the language's verdict.

## Consequences

- Breaking for the CLI, with no 0.1.1 shim (decision 24): `--strict` is gone from `check` and `dev`;
  `--models` and `--cassettes` moved to `gate check`; `--federation` became `--against`. In-repo scripts,
  templates and examples call the layers directly; the Upgrade Guide holds the mapping.
- `agboss check` no longer says whether a variable is set (it names them, by use); `gate check` fails on a
  required variable nothing sets, never printing a value.
- A project that wants today's `--strict` writes one line in a protected file instead of a flag in a script.

## Alternatives not chosen

- **No warnings in the language.** Advice that reads only the source would then live in a layer defined by
  reading the repository and git.
- **`--strict` kept as a flag of `check`.** A mode that changes the language's verdict, kept in a script an
  agent can edit.
- **Three binaries.** One CLI, one vocabulary; the layers are commands.
