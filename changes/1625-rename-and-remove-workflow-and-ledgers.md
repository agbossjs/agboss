---
section: Fixed
issue: 1625
---

**`agboss rename` and `agboss remove` support `--workflow`, exact ledger matching and stale-approval reporting** (#1625):
both commands accept `--workflow <name>` and resolve component references via the TypeScript language service so
nothing in another workflow sharing the same name or class name is unwired, moved or deleted. With `--workflow` or a
duplicate component name, cassettes and intents that cannot be told apart by name alone are left untouched and listed
in `checkByHand`. `rename` keeps filenames that do not start with `<oldStem>.`, writes VCR cassettes in direct RFC 8785
key order, checks only `reply.tool_calls[].name` for staleness, and fails closed on corrupt JSONL lines
(`refactor.ledger-invalid`), corrupt cassettes (`refactor.cassette-invalid`) and symlinks (`refactor.path-outside`).
`remove` captures matching eval suites before unwiring by resolved symbol or exact string literal, reports
`staleApprovals` (with `nextCommand` and warning) without editing the ledger, checks dedicated tests by resolved
symbols, and drops empty named import braces from default-plus-named imports. `agboss inspect`'s workflow filter
follows imported bindings through barrels rather than unrelated re-exports. No migration.
