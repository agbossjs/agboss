---
section: Fixed
issue: 1647
---

**Guarantees P7 states the lease renewal interval of the code** (#1647): the guarantee still said a holder that has not yet seen a cancel at a renewal waits "up to 10 s"; a renewal runs every `RENEW_EVERY`, 7.5 s. The docs test that reads the interval from the code now also catches the wording "at a renewal (up to N s)". No behavior change.
