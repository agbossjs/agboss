# PII policies

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

A `@PiiPolicy` says which personal data the models never see as is (#120). Policies are listed in
`piiPolicies` of `@Application`, `@Workflow`, `@Agent` and `@Router`: the lists add up, and an agent
or a router removes an inherited one with `excludePiiPolicies` — for its own model and tools only;
logs, traces, observer events and `result.record` stay masked by the application's and the
workflow's lists. Masking happens only at the model boundary: what a model reads is masked, what
it gives back is revealed before any DTO is validated, so the scope, the checkpoint, every tool,
action and finish see real values. A model's signed or encrypted thinking goes back to that model as it came
(#1609) — its provider refuses a changed one —, so its tokens stay tokens in the checkpoint, and
a value 0.1.3 revealed in a signed one goes back as its 0.1.3 token; traces and logs mask it
like any text. `tokenize()` is the reversible one — a tool gets the
address the model only saw as `<email:7f3a91c2d4e5b608>` (an HMAC of the value with the policy's `secret`, else the storage's `piiSecret`; the
token map is kept in the execution's checkpoint). A `block` rule fails the execution
with `PiiError.Refused` (`kind`, `refusal`) when the value comes in or is in an answer, and rejects
only the call when it is in tool arguments or a tool result.

A model the framework calls on an agent's behalf reads through that agent's policies too (#708):
its knowledge base's reranker, its judges' and its arbiters' models, and a `DecisionModel` a tool
of the agent asks (#1707). A tool's decision is read as a judge's: the request serialised, every
string of its state and its questions masked (a png, jpeg or webp image as it is, any other media
refused, #1703), and exactly that copy sent; a detector that fails or times out refuses the call
(`PiiError.DetectionFailed`), never sends it unmasked. A decision's keys are never masked: a key the policies
would change (at any depth, a question id or a choice's option too) refuses the call
(`PiiError.Refused`), and an image's `detail` other than `auto`, `low` or `high` is refused as an
unknown shape.

**A tool's answer that cannot be made ready for its model is withheld, and the step goes on** (#1763). The tool has run — it may have made a payment — so a
failed step would be harmful: its retry, or the step behind its `.onError`, would do the work again. When a detector throws or does not
answer in time on a tool's answer, or on the text of a file in it, the call stays done and nobody gets the answer: the model reads that "the tool HAS run
and what it did stands", why the answer is withheld as one word, and that it must not call again, with the call's id; the record, `onToolEnd` and the spans
have `<withheld: the tool ran, its answer could not be made ready>` in its place, and the searches the tool made keep their number of passages, no passage and no query.
The same holds for whatever else fails after the tool has run (`ToolAnswerWithheldReason`): `detection`; `output` — the tool gave
something that does not fit its output DTO (the log says where); `files` — a file of the answer cannot be read, transcribed or
redacted, is over the agent's limits, is over the inline cap with no file store listed, or does not match its own digest; `guardrail` — an input guardrail cannot decide on them; `interceptor` — an [after hook](Tools#tool-interceptors)
throws or gives no output of the tool; `file-store` — the store does not take a file; `processing` — the answer cannot be written as text or recorded. A withheld
answer's files are never written to the store. A cancel, a `LimitError` and a lost lease end the step as anywhere. The detector is not asked again about that answer. It is told by an error in the log
(`tool.answer-withheld`: the tool and the name of the error, never its text; for a file over the inline cap or with a wrong digest also `advice`,
what to change, which the record's placeholder ends with too), by a
`pii.tool-answer-withheld` row of the [audit log](Several-instances#the-audit-log-501), by
[`onToolAnswerWithheld`](Observability#withheld-tool-answers-1763) and by the counter `agboss.instance.pii.tool_answers_withheld`. The sentence is a request to the
model, not a lock: a payment tool still makes its call through `Idempotency`. Everything the model would send or read otherwise is
as before: a detector that fails on the instructions, the input, a tool's arguments or an interceptor's reply (no tool ran) refuses the call with
`PiiError.DetectionFailed`, and a `block` rule that finds a value in an answer refuses that call. So a detector that stays down still fails the
step at its next model call with new text, after the tool ran: a side path behind `.onError` that does the same work must call
`Idempotency` with the same `name` and business `key`, or look first ([Rollback](Rollback#how-onerror-behaves)).

**A key of an object that holds a value** is refused in a new call and replaced in what is already there. A tool call whose arguments have a
key a policy finds a value in is refused with `PiiError.Refused` before the tool runs, whatever the rule does (`mask`, `tokenize` or
`block`): the refusal names the policy, never the key; the call stays in the
conversation without its arguments, so the model reads the refusal and writes the call again, within the agent's limits. In the copy of the history a model reads — a
past call, a judge's chat, a turn a custom compaction reads — the key is a surrogate: its masked form with a keyed digest
(`<email>#7f3a91ab`), or its token under `tokenize()`. Within a tenant one key is one surrogate in every call, so a thread goes on and the model can refer
to it; at another tenant its digest is another one (and its token is another one, as in a text); two keys that would be one name are numbered (`#2`), so no value is lost. The stored history stays as it is, and a tool call with a
surrogate for a key is refused. It is told by its form, whoever made it — an earlier answer of the thread, another agent —, in any letter case and with text around it;
a value of an argument may name one, so a tool that sends to an address checks in its DTO that it is one (`@Email()`, not `@Text()`). The free keys of an agent's final answer (a record's, a map's) reach your code as the same surrogates. A
`block` rule refuses all of these. The names a tool's, an answer's or a workflow's DTO declares are your code: never searched, never
replaced, so the answer still fits its DTO. Keep such a value in a field, not in a field's name.

The digest is made under the policy's `secret`, else the storage's `piiSecret`; with neither, a surrogate is the same within one execution
(resumed after a restart too), as a token is, and another one in the thread's next execution: enough for a store in memory. `agboss doctor`
says so (`pii-secret`, informational) and names the policies.

**Detection reads strings, never numbers.** A number that looks like a phone or a card is most often a timestamp or an id, so no detector
is asked about it: store a card, an identity number or a phone as a string, or mark the numeric field `sensitive`. A `sensitive` number or
`bigint` is hidden wherever the framework shows or sends it: in events, spans, records, history, log lines and requests to a model. A
number copied into a field that is not `sensitive`, or computed from one, is a plain number again.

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
component injects is masked as the framework's own log is. A project's own detector may take `timeout` (default five seconds, `[pii.timeout-invalid]` for a value that is not a positive duration up to a day) for one log entry: past it, or past the end of `app.close({ timeout })`, the entry is written as `<masked: the PII mask failed>` (its attributes as `{ maskedError }`), never raw, and the entries behind it go on. The same `timeout` bounds every other place the mask runs without a model (observer events, trace data, `result.record`, the stored start and finish lines, an operator's reason, stream masking): one deadline per string, so a slow detector masks a long record; once a string passes it — or the detector throws — the detector counts as stuck and every string still to mask is `<masked: the PII mask failed>` at once (never `N` times the timeout), the event or record keeps its shape (the framework's and the DTOs' field names; any other key is the placeholder) and a late answer is swallowed. A walk also has a total budget of 24 timeouts (two minutes by default): past it the rest is the placeholder at once. A detector that answers at once (no promise) is held to both bounds between two strings, and the event loop gets its turns; but one call that blocks cannot be interrupted — it holds the event loop, the leases' heartbeats included, until it returns, and only then counts as late: keep its patterns linear. A line the framework itself writes (an observer that threw, a recovery that failed) waits in the same queue for a detector that answers later, within the same bounds. A detector that ran past its `timeout` on a log entry is not asked again for a while (one timeout, then twice as long each time, up to a minute): the entries of that while are the placeholder at once. The strings given up on are told on the log as `pii.mask-failed` (a warning with their count, never their text). At the model boundary the same `timeout` (a `PiiRefusal` text gets the default) fails closed: a detector that does not answer refuses the model call with `PiiError.DetectionFailed`, and so does one that throws — the error names the policy and carries nothing of the detector's own, which may quote the text —, the placeholder is never put in a prompt, and the step ends with its lease released. Under `testWith` an unset key gets a
fixed test key, and `mockModel(CustomerPiiPolicy)` scripts its model detection (`pii:<policy>` in
the spend). Wiki → Guards (PII).

Observers' events hide the `sensitive` values of their execution's contexts too. When nobody can know those values (a checkpoint that no
key opens, or a process that died before its start was written), the event and the error in the history record are told without their
texts; such an event keeps its thread id as it is, so never use a personal value, such as a phone number, as a thread id.

**`maxMatchLength` and the execution stream.** A model's text is written into its tree's execution stream as it is said, masked by the workflow's policies. A project's own detector may declare `maxMatchLength` (a whole number from 1 to 8192, `[pii.max-match-length-invalid]` otherwise): the most characters it needs to tell one match — the match and all the text it reads on either side of it. When every project detector of the chain declares it, the stream keeps the newest `max(128, the largest declared)` characters back, and shows the text before them a sentence at a time, only where masking the two halves apart gives the same text as masking the whole (the real masks, slow or not). When any project detector omits it, its matches are unbounded: nothing of the attempt's text is written before the attempt ends, then the whole text is masked once; past 16 KiB it is written as `<masked: the PII mask failed>`, never raw, and so is everything said after it in that attempt.

**Leave the bound out when you are not sure of it: one that is too small can show personal data in the stream**, because the start of a longer match is written before the detector can tell it. The detector is asked with the newest text already shown in front (about four times what waits, 8 KiB at most; a detector paid by the character reads that text again), so this much is caught: a match longer than the bound — a warning `pii.match-too-long` names the policy, never the text — and an answer that contradicts what was shown. The rest of the attempt is then `<masked: the PII mask failed>`; what was written stays written. A match that began before that text, or one the detector never gives whole, is not caught. Everywhere else a match longer than the bound fails closed too (`PiiError.DetectionFailed` at the model boundary, the placeholder in an event or a record).

The declarative policies need no bound. A value of a format that is told only by its end — a private key's block, a JWT, a password after a gap — is not cut either: nothing after the place it may have begun is written until it is told, and past 16 KiB the rest of the attempt is the placeholder. A private key's block with no END line (an output cut short) is masked from its BEGIN line to its last line of base64, whatever stands between its lines: line numbers, a log's prefix, a comment, markup, escaped line breaks; a `+`, `/` or `=` written as a code (`\u002B`) is a part of its line. A line of a key is a run of at least 16 base64 characters that begins at most 1024 characters after the line before it; the first one has capital and small letters and a digit, or begins as every PEM key does (`MI`). A BEGIN line with no such line after it is only named by the text: nothing is masked, a block rule does not refuse it, and a stream waits 1024 characters for the key and goes on.

**What this does not catch** of a private key with no END line: one cut within the first 16 characters of its first line; one written in lines shorter than 16 characters or with spaces between its letters; a line that begins more than 1024 characters after the one before it (in a stream also when an END line comes later); the last line when it is shorter than 16 characters and either not set off as the lines before it are, or letters alone with another word after them (`AvOZmVrEWy ok`: nothing tells them from the words of a sentence); a key with no BEGIN line. The other way round, a long id or token within 1024 characters after a BEGIN line is taken for a key, and so is any text between a BEGIN line and an END line that a text names together.
