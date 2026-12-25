---
section: Fixed
issue: 1758
---

**An `IsolatedWorker` child of a signed build runs** (#1758): the process of the child was checked with the framework's own file as the program, so start refused it (`[build.entry-not-in-build]`, or `[build.manifest-missing]` with a working directory outside the build), and the parent forked it again without end. Without `AGBOSS_SIGNERS_ROOT` and outside the build's directory it ran unattested without a word. The process is now checked with the application's module as its entry, against the manifest its parent was checked with, and verifies the signature, the files and the profile itself. Where the parent was held to no manifest, the process looks for none either; with `AGBOSS_SIGNERS_ROOT` set a missing manifest is still refused. `AGBOSS_UNATTESTED_START_REASON` works for it as before. No migration.
