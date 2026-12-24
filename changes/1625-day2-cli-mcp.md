---
section: Added
issue: 1625
---

**Day-2 commands for a coding agent: `agboss inspect`, `rename`, `remove`, `test` and `mcp-cli`** (#1625).

- `agboss inspect <target>`: one workflow or component as a compact slice (placements with their flow edges and Path scope
  slots, hashes, shapes, effect, bounds, covering tests, eval suites and intents, VCR cassettes), by name, class name or file;
  an unknown target is exit 2 (`inspect.not-found`) with the closest name.
- `agboss rename <old> <new>` and `agboss remove <target>` need `--dry-run` or `--yes` (exit 2 otherwise). The edit is made in
  memory, `agboss check` runs on the result in a throw-away copy (exit 3, `refactor.breaks-graph`, nothing written, when it
  fails) and the files are then written all or nothing. `eval/approvals.jsonl` and signed intent files are never edited; the
  stale approvals are listed with their `nextCommand`.
- `agboss test [<target…>] [--vcr <mode>] [--vcr-node <name>]`: the project's tests as one envelope; exit 7 on failure
  (`tests.failed`, `test.missing`). `--fuzz`, `--chaos` and `--seed <n>` set `AGBOSS_FUZZ`, `AGBOSS_CHAOS` and `AGBOSS_FUZZ_SEED`; the summaries of `fuzzWorkflowPaths` and `verifyCrashRecovery` (appended to `AGBOSS_TEST_SUMMARY_FILE`) are `result.fuzz` and `result.chaos`, a violation is exit 7. With `--fuzz` or `--chaos` a workflow no test covers, or that no suite that ran proved (a summary names its workflows), is proved directly, with no test file: in a sealed process (in-memory stores in the place of every listed one, no network, no other process, writes in a temporary folder only), where an attempt to reach out, to write elsewhere or to load a native addon is a failure (`proof.sealed`). `--profile <list>` names the profiles those proofs run on (default `test`, told as `result.profile`). A flag nothing answered is exit 7 (`test.unproven`). A workflow with no `Idempotency` seam has nothing for `--chaos` to verify: its run says `nothingToVerify`, a warning names it, and the exit code stays 0. `fuzzWorkflowPaths` takes `profile`, as `testWith` does; a variable with no value ends it with that `config.environment` error instead of one violation for each path. A project's own repository on `SqliteConnection` runs on a SQLite database in memory; a workflow that reaches a store package's connection is refused by name.
- `agboss mcp-cli [--cwd <dir>] [--read-only] [--call-timeout <ms>] [--stop-grace <ms>] [--drain <ms>] [--input-grace <ms>]`: every headless command as an MCP tool on stdio, built from `COMMANDS`, no
  dependency. A call runs without a shell in a fresh process, on the code as it is on disk, and ends with its process group when it is done, cancelled, over `--call-timeout` (default 30 minutes) or left by a server that is gone; the end of stdin stops the calls that wait at once and the running ones after `--input-grace`. It gets only the environment variables the project names, and those that say which CI run this is. Its `cwd`, path options and positionals are confined to the server's folder, every call gets a fresh copy of the
  environment, and with `--read-only` `agboss_test` runs replay only and refuses `fuzz` and `chaos`, no tool has an option that writes a file (`output`), and there is no `gate run`, `eval matrix`,
  `eval shadow-replay` or `eval calibrate --live`: they run commands or actions of the project, or spend money. `gate run` and `eval matrix` are labelled `writes-external` (were `read-only`), `AGBOSS_NOTIFY_*` reach `gate run` alone.
- `agboss holds list`, `agboss erase status` and the dry runs of `holds` and `erase` only read: the instance they started was a build that worked, so it could take over
  executions, resume erasures, delete what was out of its time and claim queued executions.
