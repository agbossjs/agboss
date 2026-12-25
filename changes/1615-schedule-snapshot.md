---
section: Fixed
issue: 1615
---

**The run of a schedule's slot starts on the next build too** (#1615, #1614): a worker that queues a slot's run, or finds one that another instance queued before it died, makes sure that the snapshot of its build is stored, as `app.enqueue` does. A worker that had not renewed its liveness for long could lose its snapshot to a sweep, and when its build then went away no other build could start the run it had left. A reserved slot whose run already ended and was collected counts as fired; before, it could be told as erased.
