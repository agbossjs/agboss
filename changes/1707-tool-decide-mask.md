---
section: Security
issue: 1707
---

**A tool's `DecisionModel` reads through its agent's PII policies** (#1707): `decide({ state, questions })` asked inside a tool of an agent with PII policies sent the state and the questions as they were, so a value the agent's model only saw as a token reached the decision model in clear. The request is now read as a judge's decision is: serialised, every string of the state and of the questions masked under the agent's policies (a png, jpeg or webp image as it is), and exactly that copy sent; the masking's cost is the tool call's spend. A detector that fails or times out refuses the call with `PiiError.DetectionFailed`, a block rule with `PiiError.Refused`; nothing is sent unmasked. Without PII policies nothing changes. No migration.
