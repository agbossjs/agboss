---
section: Fixed
issue: 1488
---

**The working-days test oracle counted a 25-hour date one minute short** (#1488): a random seed of
the #1310 property found it on Pacific/Chatham, where the oracle's minute scan began a day before
the start and missed the first minutes of the start's own date. The calendar was right; only the
test oracle changed. No migration.
