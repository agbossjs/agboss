---
section: Fixed
issue: 1688
---

**Fault scenario 18b holds the follow-up's read of the pause, never the notice delivery's** (#1688): 18b held pod a's
first read of the pause by id (`pause.find`) to force the cancel ahead of the resume. The pause's `opened` notice is
delivered by a read of the same pause on the same pod, at once or at a later tick of the delivery look. Under CI load
that read came after the hold was armed and was held in the resume's place. The resume then ran unheld against the
cancel, and both 18b and its sabotage case failed or passed for the wrong reason (`b's cancel []`, the refusal
`expired`; the pause never expired). `pausedTask` now returns only once that notice is delivered and acknowledged, so
the follow-up's read is the only one left. The suite's checks are unchanged. Fault-suite fixtures only, no runtime
change.
