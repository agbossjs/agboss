---
section: Fixed
issue: 1598
---

**The fault kit's wait for pause notices ends when the notices of a reassignment are told** (#1598): it asked `opened` and
`closed` of every pause, where a replacement is told `reassigned` in place of `opened` and a replaced pause is not told
`closed`, so scenario 28 waited out the whole wait bound (24 s at scale 10, 240 s on a real clock) after every
assertion held. It now asks what the invariant `notices-once-each-in-order` checks; scenario 28 runs in 8 s, not 30 s, on SQLite.
