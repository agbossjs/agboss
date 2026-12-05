---
section: Breaking
issue: 996
---

**`ComponentKind.FileMasker` is `ComponentKind.FileRedactor` (`"file-redactor"`), and a version 1 VCR cassette is no longer read** (#996): the component kind, its cost category (`file-redactor:*`, which the gateway and the registry already reported) and every in-repo use follow the `@FileRedactor` decorator's name; a stored `"file-masker"` is not read as a kind any more. A cassette of format version 1 (recorded before #395, no prompt or schema hashes) fails a replay with `CassetteMissingError`, `agboss check --cassettes` lists it as `[test.cassette-missing]` (no `hint:` line any more), and `CassetteCheck.hints` and `v1HintOf` are gone — re-record it once with `AGBOSS_VCR_MODE=record npm test`.
