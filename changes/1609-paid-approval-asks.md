---
section: Fixed
issue: 1609
---

**What a channel pays to ask about an agent's tool call is booked** (#1609). A channel's `send` (or a selector or a calendar) that made a call
with a `costPerCall` while an agent asked for an approval, or asked a question role, had its price reserved, then released and never
booked: it was in no budget and in no `spend`. A `SpendRecorder` there failed the agent with `[spend.outside-step]`. Both are now
the tool call's spend (`tool:<name>`), once, also when the execution pauses or the ask fails: `spend.byCaller` and the ledger name it alike (a cancelled child hands its spend up under the parent's step).
What a tool's interceptor paid keeps the tool's name too when preparing the call then fails. No migration.
