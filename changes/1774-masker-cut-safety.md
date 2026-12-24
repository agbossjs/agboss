---
section: Security
issue: 1774
---

**The execution stream cuts a masked text only where the cut is proven, and a masker's buffer is bounded** (#1774, review
0.1.4): the text of a model's attempt was cut at a sentence end or a whitespace without proof that no value lay across the
cut, a value told only by its end (a private key's block) could be written while it was still being said, and a run with no
whitespace was held without bound.

- A cut is made only where masking the halves apart equals masking the whole, never after the place a private key, a JWT, an
  address, a password after a gap or coordinates may have begun; what is written is the text the proof was made with. A window
  of 16 KiB with no such place, or a mask that fails, is `MASK_FAILED`, and so is the rest of the attempt.
- A text with no whitespace is cut too: after `。`, `！`, `？`, `、` and `，`, and past 4096 characters at any place the proof allows, so
  an answer in Japanese or Chinese is written as it is said and a minified JSON answer is not lost at 16 KiB. No cut divides a
  character of two units (an emoji).
- The place of a cut is looked for in a few steps, not at every whitespace: an answer with a value that has hundreds of
  whitespaces in it no longer holds the process up.
- `PiiKind.PrivateKey` masks a block with no END line from its BEGIN line to its last line of base64, a `+`, `/` or `=` written as a code (`\u002B`) included, whatever stands between its lines
  (line numbers, a log's prefix, a comment, markup, escaped line breaks), at the model boundary too: a key cut short is still a
  key. A BEGIN line that a text only names, with no line of a key within 1024 characters, is no match: nothing after it is masked, and a
  block rule does not refuse it. A PGP private key's block is matched as well. What is still not caught is listed in the wiki
  (Core-PII-Policies).
- New `maxMatchLength` on `@PiiPolicy({ action, maxMatchLength })` (a whole number from 1 to 8192, `[pii.max-match-length-invalid]`):
  the most characters `findMatches` needs to tell one match, the text it reads around it included. When every project detector
  declares it, the newest `max(128, maxMatchLength)` characters wait and the text before them is written as it is said. When one
  omits it the attempt's text is held until the end and masked once (past 16 KiB: `MASK_FAILED`). **A bound that is too small can
  show personal data**: a longer match is told only within the text at hand (then `MASK_FAILED` for the rest, and
  `pii.match-too-long` with the policy's name, never the text); leave it out when you are not sure of it.
- An observer event, a trace, a record and the stream mask each string under its own deadline (`timeout`), the walk under
  24 timeouts; the strings given up on are told as `pii.mask-failed` (a count). A detector that answers at once is held to
  both between two strings; one call that blocks cannot be interrupted.
- `agboss db migrate --online-only` and `--dry-run`, and `agboss db check --online-only`, are refused for a driver that
  migrates a schema it cannot inspect (`MigrationRefusal.Uninspectable`, the CLI's `db.uninspectable`); `db check` without the
  flag answers `ready: null` for it, no longer `true`.
- New assembly warnings `application.in-memory-root-queue` and `application.in-memory-execution-stream`: durable execution
  stores (records, pauses, checkpoints, leases, the child queue) beside an in-memory root queue or execution stream.

**Migration:** a project detector without `maxMatchLength` no longer streams its attempt's text mid-attempt; declare the bound
to stream it as it is said, only if it really has one.
