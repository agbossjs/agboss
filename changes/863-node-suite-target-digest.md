---
section: Fixed
issue: 863
---

**`eval --affected` no longer skips a suite of one node whose target changed** (#863, decision 145): a change to
the prompt, code, model, tool or knowledge base of the `@EvalSuite({ target })` agent left the suite "unaffected".
The baseline's `runtime` now records `targetDigest` (the source closure of the target and its bound tools, judges,
guardrails and policies, its knowledge bases' identity, the prompt and model identity of its slots, and the
application's operational configuration; no endpoint, no core version or lockfile), compared by `eval plan --affected`,
`eval run --affected` and `eval status`; it is not part of the signed `suite-policy` surface, so `agboss gate check`
asks for no new signature. A change of a judge alone leaves it unchanged, so `eval rescore-baseline` still applies.
A target that cannot be pinned is `target-unpinned` and always runs. The same digest stops a prompt edit of a node
suite from being attributed to provider drift. **Migration:** a baseline of a node suite written before this has no
`targetDigest` and counts as affected once; save it again with `eval run --save-baseline`.
