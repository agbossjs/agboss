---
section: Fixed
issue: 1655
---

**The release flow formats the assembled changelog** (#1655): `scripts/changelog-assemble.mjs` keeps each fragment's text, so a code span that wraps or a list item of two paragraphs came out as 17 lines prettier then re-wrapped, and a release PR failed the format check. `assemble_changelog` of the release checklist now runs the repository's own prettier on `CHANGELOG.md` before it commits (the satellites run the same function), and a test holds the committed section to `prettier --check`.
