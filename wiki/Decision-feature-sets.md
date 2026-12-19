# Decision feature sets

A decision model (for example `google/gemini-decision-2`) answers many typed questions about one input in
one call. A **feature set** is that catalog of questions as a value: hundreds of features, each with its own
version, asked whole or in part, with the answers typed from the catalog (#1703).

## Define a set

```ts
import { Decision, defineFeatures } from "@agboss/core";

export const tone = defineFeatures({
  group: "tone",
  tags: ["safety", "support"],
  features: {
    angry: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    urgency: Decision.score("How urgent is it?", ["none", "low", "high"]),
  },
});
```

`defineFeatures` returns a frozen `FeatureSet`: a value, not a component. A feature id is `A-Z a-z 0-9 _ -`;
an empty set is refused (`[feature-set.invalid]`). `group` and `tags` are shared by the features of the call and
are only for choosing (`pick`). A catalog split across files is joined with `joinFeatures(a, b)`; an id in
two of the sets is refused.

**Literal data only.** The arguments of `defineFeatures` are literals: no environment read, no IO and no text
computed at import (a template with a substitution, a concatenation, an identifier, a spread). Otherwise the
feature versions and the source digest of the components that ask the set ([ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface))
could not be stable. `agboss check` reports a call that is not literal as `[feature-set.not-literal]` (exit 3).

## Ask it

```ts
import { Decision, DecisionModel, defineFeatures } from "@agboss/core";

const tone = defineFeatures({
  features: {
    angry: Decision.boolean("Is the customer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
  },
});

// in a tool or an action: deps: [DecisionModel]
export async function readTone(decisions: DecisionModel, message: string) {
  const answers = await decisions.decide({ state: message, features: tone });
  return { angry: answers.angry.probability, topic: answers.topic.choice }; // a number, "billing" | "tech"
}
```

`decide` takes exactly one of `questions` (ad hoc, as ever) or `features`; both, or neither, is
`[feature-set.questions-xor-features]`. A part of a set is `set.pick({ groups?, tags?, ids? })`: a pick by `ids`
types the answers by them, a pick by groups or tags gives the ones asked. Every feature goes in **one** call:
the framework has no cap on the number of features and no chunking; what the model refuses comes back as the
provider's own error ([Model providers](Model-providers)).

Any component with a decision model can ask a set: a tool's or an action's `DecisionModel`, a judge's
`JudgeDecisionModel` and a hybrid arbiter's `ArbiterDecisionModel`.

List the sets a workflow asks in `@Workflow({ features: [tone] })`: assembly checks them (an id in two of them is
`[feature-set.duplicate-id]`) and their versions become part of the workflow's `prompt_version`, so a changed
feature is a changed build.

## Versions

- A feature's version is a content hash of its **id, kind, instructions and criteria** (a choice's options, a
  score's levels, a boolean's two meanings). Its group and tags are not in it: moving a feature to another
  group changes no answer. Renaming an id is a removed feature and an added one.
- A set's version (`set.hash`) is the hash of its members' versions, whatever order they were declared in.
- **The execution record** keeps each answer with the version of the feature it answered: the cost line of the
  decision's call (`result.record.spend.trace[i].features`, and the same in a step's `spend`) is
  `{ [id]: { hash, answer } }`.
- **VCR cassettes** keep the versions of a recorded decision. A replay of a call whose feature changed since is
  a `StaleCassetteError` (`changes: ["feature"]`, `features: [ids]`); a call over other features still replays,
  and `AGBOSS_VCR_MODE=record-stale` records only the stale ones anew. `agboss gate check` finds the same without
  a test ([Testing](Testing#stale-cassettes-395)).
- **`agboss features diff <ref> [--json]`** lists the features added, removed and changed against a git ref,
  read from the source as data ([CLI](CLI#run-inspect-evaluate)):

```text
$ agboss features diff origin/main
+ refund  (src/intent.features.ts:3)
- angry  (src/tone.features.ts:3)
~ topic  (src/tone.features.ts:3)
origin/main: 1 added, 1 removed, 1 changed, 1 unchanged
```
