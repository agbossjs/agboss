---
section: Fixed
issue: 1609
---

**A stop, cancel or pause that arrives between two passes takes effect before the next step** (#1609). An execution that was about to start a new pass now checks for a durable stop, cancel or pause before entering any step, so it neither starts a step nor marks an answer as taken after the request was stored.
