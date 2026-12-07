---
section: Added
issue: 863
---

**`agboss eval prune-cache [--max-age <duration>] [--max-size <mb>] [--replay-cache <dir>]`** (#863): the flat, one-level cleanup of the derived caches at $0, with no application and no key. The judge gate's verdicts in `.agboss/eval-cache/` and a named replay-cache folder lose the files older than `--max-age` (default 7 days), then the oldest ones until the folder fits `--max-size`. It removes regular files directly in the folder only: never a link, never a folder below it, never anything outside it.
