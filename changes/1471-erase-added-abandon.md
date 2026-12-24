---
section: Fixed
issue: 1471
---

**`abandonUndo` asked for on an erasure that is already open is kept with it** (#1471). A second `app.eraseData` (`agboss erase
… --abandon-undo`) on an `Ingress` instance found the open request, dropped the option without a word, and the recovery sweep
went on waiting for the undo. The option, with its `undoDrainTimeout`, now goes by the request whichever instance runs it
next. While another instance runs the request the call fails with `erasure.abandon-not-kept` (`agboss erase`:
`erase.running`, exit 4) and changes nothing. A later call without the option does not take it back. No migration.
