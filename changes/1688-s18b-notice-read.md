---
section: Fixed
issue: 1688
---

**Fault scenario 18b forces the order it checks, with no third actor in its race** (#1688): two unforced actors could
change 18b's outcome under CI load. Both 18b and its sabotage case then failed, or passed for the wrong reason. The pause
never expired: the `expired` refusal came from the sabotaged store reading the cancelled pause as pending.

- The delivery of the pause's `opened` notice reads the pause by id on pod a, the very read 18b holds for the follow-up's
  resume. When that read came after the hold was armed, it was held in the resume's place, and the resume ran unheld
  against the cancel. `pausedTask` now returns only once that notice is delivered and acknowledged.
- b's `CancelTask` marks the tree before it takes the tree's lease to end it. Any pod's sweep ends a resting tree that
  carries the mark (#1152), so a's sweep could withdraw the pause in b's place. 18b's cancel (`cancelOnB`) now keeps
  a from taking the tree's lease until b's cancel has answered.

The suite's checks are unchanged. Fault-suite fixtures only, no runtime change.
