---
section: Changed
issue: 1485
---

**`@agboss/opensearch` is a framework package of the supply-chain stage** (#1485, #701): `agboss gate run protected|release` verifies its npm Sigstore provenance like every other `@agboss/*` package — built by `.github/workflows/release.yml` of `https://github.com/agbossjs/opensearch` from a tag `opensearch-v<semver>`, never a branch, an unprefixed tag or another package's tag — and seals it into `packageProvenance`; before this release a lockfile that resolved it failed the stage closed as an unknown package of the scope. The stage's tests now also pin the refusal of a Fulcio authority or a Rekor key outside its validity at the time the release was logged, and of a log entry moved off the certificate's validity window.
