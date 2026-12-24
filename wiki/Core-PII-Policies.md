# PII policies

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

A `@PiiPolicy` says which personal data the models never see as is (#120). Policies are listed in
`piiPolicies` of `@Application`, `@Workflow`, `@Agent` and `@Router`: the lists add up, and an agent
or a router removes an inherited one with `excludePiiPolicies` — for its own model and tools only;
logs, traces, observer events and `result.record` stay masked by the application's and the
workflow's lists. Masking happens only at the model boundary: what a model reads is masked, what
it gives back is revealed before any DTO is validated, so the scope, the checkpoint, every tool,
action and finish see real values. `tokenize()` is the reversible one — a tool gets the
address the model only saw as `<email:7f3a91>` (an HMAC of the value with the policy's `secret`, else the storage's `piiSecret`; the
token map is kept in the execution's checkpoint). A `block` rule fails the execution
with `PiiError.Refused` (`kind`, `refusal`) when the value comes in or is in an answer, and rejects
only the call when it is in tool arguments or a tool result.

A model the framework calls on an agent's behalf reads through that agent's policies too (#708):
its knowledge base's reranker, its judges' and its arbiters' models, and a `DecisionModel` a tool
of the agent asks (#1707). A tool's decision is read as a judge's: the request serialised, every
string of its state and its questions masked (a png, jpeg or webp image as it is, any other media
refused, #1703), and exactly that copy sent; a detector that fails or times out refuses the call
(`PiiError.DetectionFailed`), never sends it unmasked. Keys are never masked: a key the policies
would change (at any depth, a question id or a choice's option too) refuses the call
(`PiiError.Refused`), and an image's `detail` other than `auto`, `low` or `high` is refused as an
unknown shape.

What `Embeddings.embed` sends reads through the same policies (#1713): those of the agent whose tool embeds,
or, for an `@Action`, its undo, or a service either calls, the workflow's with the application's (an
action belongs to no agent). Every value is its kind's placeholder (`<email>`), never a run's token, so the
same text masks to the same input in every run and on every instance: what one run indexes, a later run's
query finds. A detector that fails or times out refuses the call, a block rule refuses it with
`PiiError.Refused`; nothing is embedded unmasked. An agent opts out with `excludePiiPolicies` only. An
action's `DecisionModel` reads as a tool's does, through the workflow's and the application's policies. An
undo the recovery sweep finishes on another instance reads through the workflow its tree's record names, as
loaded there. Outside any execution (a `@Rag` indexed or searched from `onInit`, a schedule,
`agboss rag index`), the application's own policies apply.

<!-- snippet-context
import {
  Injectable,
  PiiAction,
  PiiGroup,
  PiiKind,
  PiiPolicy,
  secret,
  type PiiMatch,
  type PiiPolicyHandler,
  type PiiRefusal,
} from "@agboss/core";
import { Text } from "@agboss/core/dto";
-->

```ts
@PiiPolicy({
  name: "customer-pii-policy",
  description: "Contact details hidden, cards refused, names found by a model",
  rules: [
    PiiGroup.Contact.mask(), // phones, addresses, postal codes
    PiiKind.Email.tokenize(), // a kind rule beats its group's
    PiiKind.PersonName.mask(),
    PiiKind.CardNumber.block(), // the text from refusal(kind)
  ],
  model: "moonshotai/kimi-k2.6",
  secret: secret("PII_PSEUDONYM_KEY"),
  previousSecret: secret.optional("PII_PSEUDONYM_KEY_PREVIOUS"),
})
export class CustomerPiiPolicy implements PiiRefusal {
  refusal(kind: PiiKind): string {
    return `Please do not send a ${kind.id} here.`;
  }
}

@Injectable()
export class EmployeeDirectory {
  readonly ids: readonly string[] = ["EMP-0042"];
}

// a project's own detector: the framework applies `action` to every range it finds
@PiiPolicy({
  name: "employee-id-pii-policy",
  action: PiiAction.tokenize(),
  deps: [EmployeeDirectory],
})
export class EmployeeIdPiiPolicy implements PiiPolicyHandler {
  constructor(private readonly employeeDirectory: EmployeeDirectory) {}

  findMatches(text: string): readonly PiiMatch[] {
    return this.employeeDirectory.ids.flatMap((id) => {
      const start = text.indexOf(id);
      return start < 0 ? [] : [{ start, end: start + id.length }];
    });
  }
}

// a field without a format of its own: the same actions (masking ones only)
export class TicketDto {
  @Text({ prompt: "the customer's account", sensitive: PiiAction.mask({ keepLast: 4 }) })
  account!: string;
}
```

Assembly checks the lists: `[pii.conflicting-rules]` (two policies with different actions for one
kind, naming both), `[pii.duplicate-target]` (one policy naming a kind or a group in two rules), `[pii.exclude-not-inherited]`, `[pii.missing-refusal]`, `[pii.unused-refusal]`,
`[pii.kind-needs-model]` (a name or an address without the policy's `model`), `[pii.not-a-policy]`,
`[pii.secret-required]` (something tokenizes and no key is named: the start fails). A policy's
`secret` and `previousSecret` are read from their process variables when the app starts (a missing
`secret`, or a `previousSecret` that is not `secret.optional(...)`, fails the start, naming the
variable). The application's own key is `@DatabaseStorage({ piiSecret: secret("PII_PSEUDONYM_KEY"),
previousPiiSecret })`: the key of `tokenize()` fields and of every policy without its own — so one
value is one token on every instance, and logs and traces from several machines agree. A `tokenize()`
rule or a `sensitive: PiiAction.tokenize()` field with no key to make its token fails the start with
`[pii.secret-required]`; no storage, not even the built-in `InMemoryDatabaseStorage`, supplies one (`testWith` has a fixed test key, refused under `NODE_ENV=production`), and
nothing tokenizes by a key of the instance (the built-in `WorkflowStartTextDto.author` is `mask()`).
The rule reads the DTOs of an A2A peer's contract too (#1763): an `@A2AAgent` a workflow reaches whose `input` or `output` has a
`sensitive` field needs `piiSecret` as a DTO of the flow does. With a `piiSecret` the request, the result and the error text of every
outbound call are sealed in the store, and a kept record, `app.outboundCallsOf` and `app.pendingOutboundCallsOf` show those
fields as their placeholders, found by their names, and hide the error text of a failed call that may quote one. A peer the
project's code builds itself (`new PeerAgent()` inside a class, in no `deps` or `providers`) is not found by the rule.
A value held in a `sensitive` field is hidden, besides, wherever a record, `result.record`, a span or a step's log entry quotes it
without the field's name, as it was given: the same value in another spelling (`4111 1111 1111 1111` for `4111-1111-1111-1111`),
encoded or cut is not found. Add a policy for a kind of value that is written in several ways.
Rotating a key: name the old one as `previousSecret` / `previousPiiSecret`, and a value a thread has
already tokenized under it keeps its token, so a resumed execution shows the model one token per
value; the token map is in the checkpoint, so every old token still reveals. The `Logger` a
component injects is masked as the framework's own log is. A project's own detector may take `timeout` (default five seconds, `[pii.timeout-invalid]` for a value that is not a positive duration up to a day) for one log entry: past it, or past the end of `app.close({ timeout })`, the entry is written as `<masked: the PII mask failed>` (its attributes as `{ maskedError }`), never raw, and the entries behind it go on. The same `timeout` bounds every other place the mask runs without a model (observer events, trace data, `result.record`, the stored start and finish lines, an operator's reason, stream masking): one deadline per value, so once it passes — or the detector throws — every string still to mask is `<masked: the PII mask failed>` at once (never `N` times the timeout), the event or record keeps its shape and a late answer is swallowed. At the model boundary the same `timeout` (a `PiiRefusal` text gets the default) fails closed: a detector that does not answer refuses the model call with `PiiError.DetectionFailed`, the placeholder is never put in a prompt, and the step ends with its lease released. Under `testWith` an unset key gets a
fixed test key, and `mockModel(CustomerPiiPolicy)` scripts its model detection (`pii:<policy>` in
the spend). Wiki → Guards (PII).
