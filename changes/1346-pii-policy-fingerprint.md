---
section: Fixed
issue: 1346
---

**The PII policy hash tells apart what it masks with** (#1346): `PiiPolicySet.fingerprint`, the key of a cached
masked transcription, left out a policy's own `secret` (a rotated key reused a transcription tokenized under
the old one), hashed every `mask({ pattern })` regex as `{}` (two patterns collided) and ignored a policy's
`modelProvider`. It now holds a key id of each policy's own key (never the key), each regex's source and flags,
and the provider's name; a policy's `previousSecret` is what the rotation lookup hashes. No migration: a
transcription cached before is made again once.
