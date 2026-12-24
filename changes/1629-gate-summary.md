---
section: Added
issue: 1629
---

**`agboss gate run` writes its verdict into the GitHub Actions job summary** (#1629): the stages, the failed eval cases with their `FailureAttribution` and the exact `agboss eval …` command that settles each, and the approval and intent findings (`[eval.intent-required]`, `[eval.intent-scope]`, `[eval.intent-after-record]`, `[eval.approval-stale]` …) by code and item are appended to `$GITHUB_STEP_SUMMARY` on their own, where a reviewer looks first; step 1 of a pull request's gate (`--pr`) is folded while it passes. `--summary <file>` writes a Markdown file instead (relative to where the command ran, never inside the tree under `--pr`), `--no-summary` turns the automatic write off. It holds names, codes and counts only — no case text, judge reason, error message, evidence or hidden case id — and the workflow keeps `permissions: contents: read`.
