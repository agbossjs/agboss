---
section: Added
issue: 1621
---

**`agboss executions fork <executionId> --from-step <nodeId[:visit]>` and the rest of `app.fork`** (#1621, third part): run a kept,
paused or exported execution again from one of its steps, as a dry run with another prompt or model, or live. The source is never changed.

- From a **live checkpoint** too: a paused or held execution, its pause left open. Surrogates stand for its personal data unless
  `surrogatePii: false`.
- **Whose thread it is** is checked before anything of it is read: `ownerId`, or `anyOwner` with `actor`, which leaves a row in the audit log
  of the source, for a dry run too. A fork is the source's owner's, so erasing the owner takes both.
- `overrides.prompts` and `overrides.models` (agents, routers, judges, guardrails, arbiters) in a dry run, checked as at
  start. A live fork refuses them (`fork.unkept-override`): they are not kept with the execution, so a pause would lose them.
- `boundaryMode: "replay-then-live"` or `"frozen"`: a call with the very input of a kept one gets the kept answer.
- A live fork says what the source did that it could do again: `fork.sourceEffects`, handed to `onReady` before the first step. The
  CLI prints it with the writes the fork can reach, and refuses `--live-effects` until `--ack-effects` names exactly those.
- `--records <export.jsonl>` forks an execution the application no longer keeps; live, each line needs the application's seal.
- `maxSpendUsd` and `maxTokens` cap the fork (exit 8 in the CLI). A dry run may be made on an instance that registers no build.
- A `SimulationError` inside a tool ends the dry run; it was given to the model as the tool's answer before.

No migration.
