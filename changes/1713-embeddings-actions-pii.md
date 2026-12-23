---
section: Security
issue: 1713
---

**`Embeddings` and an action's model calls read through the PII policies** (#1713): `Embeddings.embed` called
from a tool sent its texts as they were, and an `@Action` (or a service it calls) that asked a `DecisionModel`
or embedded sent its request unmasked.

- An embedding now reads through the policies of the work it runs in: an agent's tool through its agent's, an
  action, its undo or a service of theirs through the workflow's with the application's. Outside any execution
  (a `@Rag` indexed or searched from `onInit`, a schedule, `agboss rag index`) the application's own policies
  apply.
- Every value in an embedded text is its kind's placeholder (`<email>`), never a run's token. The same text
  therefore masks to the same input in every run and on every instance, and what one run indexed a later run's
  query finds. Any cache keyed by the embedded text uses the masked text.
- An action's `DecisionModel` is read as a tool's is (#1707).
- An undo the recovery sweep finishes on another instance reads through the workflow its tree's record names,
  as loaded there (the version it started on, else the current one).
- A detector that fails or times out refuses the call, and a block rule refuses it with `PiiError.Refused`:
  nothing is sent unmasked. An agent opts out with `excludePiiPolicies` only.

Without PII policies nothing changes. No migration.
