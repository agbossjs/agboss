---
section: Added
issue: 1843
---

**Startup and doctor warning for short unscrubbed secrets** (#1843): secrets shorter than 8
characters cannot be scrubbed from echoed provider responses. Both application startup and
`agboss doctor` now emit `environment.short-secret-unscrubbed`, naming the field and variable,
never the value.
