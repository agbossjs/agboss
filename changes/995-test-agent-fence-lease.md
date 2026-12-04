---
section: Fixed
issue: 995
---

**A tool that uses `Idempotency` runs under `testAgent`** (#995): the frame of each `testAgent` / `app.runAgent` call holds a lease of its own (one per call, taken in the application's lease store, given back when the call ends), as a unit runner's frame does, so a tool's `runOnce` and `sendOnce` no longer fail with `context.unavailable`, and a second identical call replays its stored result instead of running or sending again. The per-port effect guard applies as before. No public name changes.
