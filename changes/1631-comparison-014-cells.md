---
section: Changed
issue: 1631
---

**The comparison page describes the 0.1.4 gate** (#1631): the AGBoss column of `docs/comparison.md` now says that an intent change is held to the nodes and cases its `scope` names (#1589), that the cited intent change must be signed in an earlier batch than the record that rewrites an expectation under it (#1590), and that `agboss gate run` appends its verdict to `$GITHUB_STEP_SUMMARY` with no case text while the workflow keeps `contents: read` (#1629). The "deliberately not in the table" caveat is gone and every AGBoss link is pinned to one commit that holds those pages.
