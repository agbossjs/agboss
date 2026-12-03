---
section: Fixed
issue: 1251
---

**An A2A stream no longer loses the first events of its run** (#1251): `SendStreamingMessage` and `SubscribeToTask` read the task before they attach their listener, and a fast delta emitted in that window was never sent as a chunk (the final artifact still converged, so only streaming fidelity suffered). A run in this process now keeps what it emits before its first listener attaches in one bounded queue (the subscriber bound: past it, nothing of that window is replayed and the stream is still correct at its end), replays it in order to the first listener and drops it when the run settles. Internal: no public name changes.
