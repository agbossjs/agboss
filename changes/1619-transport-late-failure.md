---
section: Fixed
issue: 1619
---

**A transport provider's late failure no longer ends the process** (#1619): when the caller of a model call left while the call
waited to be retried, the next attempt began under a signal that had already aborted, and the error the provider's
`complete()` or `stream()` then gave was an unhandled rejection, for which Node ends the process by default. It is handled
now, and the call ends with the caller's own reason.
