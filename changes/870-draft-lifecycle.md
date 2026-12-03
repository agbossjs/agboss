---
section: Added
issue: 870
---

**A draft becomes a case through the approval ledger** (#870, #1467): `agboss eval review --list [--limit <n>] [--cursor <id>] --json` is the read-only view for a script or an agent — each waiting item with its state (draft, stale, forked, orphaned), since when, the parts that changed and the command that signs it, one page at a time, the count of each state (draft, approved, stale, retired) and the `<suite>.eval-drafts.json` files `eval seed` wrote (drafts gate nothing). Bare `eval review` is for a terminal: a shell with none exits 2 `usage.tty-required` instead of hanging. `eval approve` takes `--case <name,…>` beside `--item`, and `eval deprecate` takes `--case <name,…>` and `--judge <name,…>` (a name no item has is a usage error, never a skip); `eval deprecate --superseded-by <text>` keeps what replaces a retired item with the reason. `agboss eval ui` shows the count of each state and the items that wait for a signature, and signs nothing. Changed: `eval review --json` without `--list` in a shell with no terminal now exits 2.
