---
section: Fixed
issue: 1625
---

**`agboss rename` and `agboss remove` support `--workflow`, exact ledger matching and stale-approval reporting** (#1625):
both commands accept `--workflow <name>` to scope target resolution to one workflow. `rename` keeps filenames that do
not start with the old stem unchanged, rewrites VCR cassettes with canonical sorted JSON (`stableJson`), and parses
`eval/approvals.jsonl` line by line to avoid prefix collisions. `remove` now reports `staleApprovals` (with
`nextCommand` and a warning) without modifying the ledger or signed intents, checks dedicated test files via the
TypeScript AST instead of regex, and drops empty named import braces from default-plus-named imports. No migration.
