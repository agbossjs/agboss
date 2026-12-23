---
section: Security
issue: 1774
---

**The execution stream never shows a value cut in two, and a masker's buffer is bounded** (#1774, review 0.1.4): the text of a
model's attempt, masked for the execution stream with a project's own `@PiiPolicy` detector, was cut at a sentence end or a
whitespace without proof that no value lay across the cut (a card in groups, "Dr. Alice Smith"), and a run with no
whitespace was held without bound.

- New `maxMatchLength` on `@PiiPolicy({ action, maxMatchLength })` (a whole number from 1 to 8192, `[pii.max-match-length-invalid]`):
  the most characters one match of `findMatches` can span. When every project detector declares it, the newest
  `max(128, maxMatchLength)` characters wait, and a cut is made only where masking the halves apart equals masking the whole.
  When one omits it the attempt's text is held until the end and masked once (past 16 KiB: `MASK_FAILED`, sticky for the attempt).
  A match longer than the declared bound fails closed and logs `pii.match-too-long` (the policy's name, never the text).
- An observer event, a trace, a record and the stream mask each string under its own deadline (`timeout`), the walk under
  24 timeouts; the strings given up on are told as `pii.mask-failed` (a count).
- `agboss db migrate --online-only` and `--dry-run` are refused for a driver without `inspectSchema`
  (`MigrationRefusal.Uninspectable`, the CLI's `db.uninspectable`).
- New assembly warnings `application.in-memory-root-queue` and `application.in-memory-execution-stream`: durable stores
  beside the built-in in-memory root queue or execution stream.

**Migration:** a project detector without `maxMatchLength` no longer streams its attempt's text mid-attempt; declare the bound
to stream it as it is said.
