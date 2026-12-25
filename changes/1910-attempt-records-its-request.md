---
section: Fixed
issue: 1910
---

**A new attempt of an outbound call records the request it sends** (#1910). After an attempt that failed for certain, the record kept the first
attempt's request. When the application's name or `propagateTenant` had changed in between, the recovery of a lost answer compared against the wrong
one, and an A2A agent could do the work of a message twice. While it is unknown whether an earlier attempt arrived, the recorded request stays. **For
store authors:** the claim of `OutboundCallRepository.markPending` may carry `request`: written over the recorded one; left out, that one stays.
`outboundCallContract` has a case for it.
