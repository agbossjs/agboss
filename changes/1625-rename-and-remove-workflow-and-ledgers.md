---
section: Fixed
issue: 1625
---

**`agboss rename` and `agboss remove` support `--workflow`, exact ledger matching and stale-approval reporting** (#1625):
both commands accept `--workflow <name>` and resolve component references via the TypeScript language service so
nothing in another workflow sharing the same name or class name is unwired, moved or deleted. `remove --workflow`
refuses (exit 3) when the component is also used outside that workflow, naming the outside files. With `--workflow` or
a duplicate component name, cassettes and intents that cannot be told apart by name alone are left untouched and listed
in `checkByHand`; files using aliased or default imports of the target are also listed in `checkByHand` on both
commands. `rename` keeps filenames that do not start with `<oldStem>.`, reuses one language-service lookup, writes
VCR cassettes in direct RFC 8785 key order, checks only `reply.tool_calls[].name` for staleness, and validates the
ledger before any disk write. Both commands fail closed before any write on corrupt JSONL lines
(`refactor.ledger-invalid`), corrupt cassettes (`refactor.cassette-invalid`) and symlinks at any path segment,
including symlinked cassettes (`refactor.path-outside`). `remove` captures matching eval suites before unwiring by
resolved symbol or exact string literal, validates the ledger and intent changes before writing, reports
`staleApprovals` (with `nextCommand` and warning) without editing the ledger, checks dedicated tests by resolved
symbols, and drops empty named import braces from default-plus-named imports. `agboss inspect`'s workflow filter
follows imported bindings through barrels rather than unrelated re-exports. No migration.
