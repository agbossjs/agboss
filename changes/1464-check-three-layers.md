---
section: Breaking
issue: 1464
---

**`agboss check` is the language, and the rest of what it did has a command of its own** (#1464, ADR-0039): three layers, each defined by what it reads, with one exit-code table so CI tells from the code alone which layer failed — `3` language, `6` compatibility, `7` project gate (`4` conflict and `5` quality keep their meaning; `8` is reserved for an eval a judge, a budget or a holdout blocked). `agboss check` is a pure function of the source: no `process.env`, no `.env`, no git, no network, no skills written; it fails on errors only. There is no migration script (clean slate): rewrite the calls.

| 0.1.1                                                                    | 0.1.2                                                                                                                                   |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `agboss check --strict`                                                  | `agboss check`, and `language: { warnings: error }` in `gates.yaml` for `agboss gate run <trigger>` (a warning then ends with exit `7`) |
| `agboss check --strict` for a required variable the process does not set | `agboss gate check <trigger>` (`[environment.missing-variable]`, exit `7`)                                                              |
| `agboss check --models`                                                  | `agboss gate check <trigger> --models`                                                                                                  |
| `agboss check --cassettes`                                               | `agboss gate check <trigger>` with `cassettes: {}` in `gates.yaml`, or `agboss gate check <trigger> --cassettes` once                   |
| `agboss check --federation <snapshot…>`                                  | `agboss check --against <path>` (a repeatable string option: `--against a.json --against dir/`; exit `6`, not `3`)                      |
| `agboss check --prompts`                                                 | `agboss check` (prompts were always checked)                                                                                            |
| `agboss dev --strict`                                                    | `agboss dev`                                                                                                                            |
| the skills synced by every `agboss check`                                | `agboss check --sync-only` (and `postinstall`)                                                                                          |
| exit `3` "invalid project"                                               | exit `3` "language"                                                                                                                     |

**Added** `agboss gate check <trigger>` and `agboss gate run <trigger>` over the new `gates.yaml` (`pull-request`, `protected`, `release`, `schedule`; unknown lines are an error), and `layer` / `exitCode` in `agboss explain <code>` and `agboss explain --list --json` (whose `codes` are objects now). `agboss check`'s `--json` result has `warnings` beside `problems`, and its report no longer says whether a variable is set. The stages of `gate run` that later waves bring (compatibility, supply-chain, tests, eval, build and attest) are named in `result.pending`, never silently passed.
