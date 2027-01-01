# 00 — The quiz-first protocol: ask before you decide a policy

Read this before you scaffold (`agboss create`, `agboss generate`) or write a decorator whose value
is a **policy** the person has not stated: how long data is kept, whether payloads are compressed,
which numbers are personal data, how much a run may cost, where the application runs. AGBoss has no
hidden defaults for these on purpose, so an agent that fills them in silently decides for the person.
The same protocol governs `agboss-pipeline` (Day 0) and `agboss-evolve` (Day 2+).

It governs **interactive** work with a person. It never blocks a headless run: `npx agboss check`,
`npx agboss gate run <trigger>` and CI ask nothing.

## 1. Known facts first

1. Take every answer from the person's message. A fact they stated is a fact; do not ask it again.
2. In an existing project read the code before asking: `npx agboss describe --json` and
   `npx agboss inspect <target> --json`. A `retention`, a `storage`, a `Compression`, a `@Budget` or a
   `holdPolicy` already in the code is settled; say it back as a fact in the situation instead.
3. Ask only the gates (section 2) whose answer is still open, and only the ones the task touches. A
   new project touches G2, G3, G4 and G5 always, and G1 when its condition holds.
4. What you would assume ("one process", "no personal data", "a shorter trace") is not a known fact.
   Ask it, or the person never learns that it was decided.
5. Begin the first question with one line that names, in plain words, every decision you will ask
   about. Ask in rounds until none is left; only then scaffold or write code.

## 2. The five gates

- **G1 — Cadence, payload size and compression.** Ask when the workflow runs on a clock or a feed
  (a webhook, polling, market data, logs, a batch) or one field carries an array or a document over
  4 KB. Options: no compression (`Compression.none()`), `Compression.zstd()`, `Compression.gzip()`,
  `Compression.brotli()`, `Compression.deflate()` or your own `PayloadCompressor`, set on
  `@DatabaseStorage({ compression })`; and `{ observability: "summary" }` on a large array field of a
  DTO, which shortens only what traces and records show — the data on the path between nodes stays
  whole. These are two decisions, so two questions: how the stored payload is packed, and whether
  traces show the large field whole or shortened.
- **G2 — Retention.** Never pick `Ttl.Forever` or `Ttl.None` silently. A `@Workflow` needs
  `historyTtl` and may set `runTtl`; `@Application({ retention })` takes `runTtl` and
  `fullPayloadGraceWindow`; a `@Memory` needs `ttl` and `keptHistory`
  (without it the application does not start). Nobody has an opinion on `keptHistory`? Write
  `{ maxSize: megabytes(8), maxTurns: 1000 }`: a thread stays under about 10 MB. Say that you did, and that it is one line to
  change at any time; `KeptHistory.Unlimited` only when the person asks for it. Offer concrete periods that
  fit the domain: a short `runTtl` and a week of `historyTtl` for a high-frequency feed, ninety days
  for an audited customer flow.
- **G3 — Personal data against domain data.** Ask which fields hold personal data (`@PiiPolicy`, the
  `piiSecret` of the storage) and which hold figures downstream nodes and operators must read
  unmasked: prices, order sizes, instrument ids, open volumes. Masking a figure the next node needs
  breaks the workflow; leaving a personal field unmasked breaks the law.
- **G4 — Money and safety bounds.** Ask the ceiling per execution, per tenant and per day (`@Budget`),
  what stops an agent that keeps calling itself (`@Agent({ executionLimits: { loopPolicy } })`), and who is told, and how,
  when an execution is held or paused (`holdPolicy`, a channel).
- **G5 — Where it runs.** Ask for every new project: one process (`ExecutionRole.All`), or the
  front door apart from the workers (`ExecutionRole.Ingress` with `ExecutionRole.Worker`, or
  `ExecutionRole.Api` with `ExecutionRole.Worker`). Only when the target is a cloud, ask also where
  the secrets come from.

## 3. How to ask

1. Use the host agent's structured question tool (`AskUserQuestion`, `ask_question`) when it has
   one; otherwise print a numbered block and stop until the person answers. Never answer for them.
   Your shell having no terminal says nothing about the person: they read your reply.
2. **One question at a time** by default. Up to four in one round only when they are independent,
   short, and about things the person has already spoken of.
3. Each question has 2–4 options. The recommended option is first and ends with `(Recommended)`.
   Every option states its price: `👍 <what you gain> · 👎 <what it costs>`. The person may always
   answer in their own words; record that answer verbatim.
4. After the answer, do the work headlessly (`npx agboss create <name> --yes …`,
   `npx agboss generate …`) with exactly the answers given, and say in one line what was written.
   `create` has no flag for retention, budgets or roles: write those answers into the generated files.

## 4. Context first: a person who sees AGBoss for the first time must understand the question

Before the question, in this order:

1. **What is going on**, in one or two sentences, with an example from the person's own project: its
   workflow, its data, its numbers. An invented example only when there is no project yet.
2. **Why it matters**: what goes wrong without an answer, told as something that happens ("the same
   candle is stored a thousand times"), never as the name of a rule.
3. **The words.** Each AGBoss term is explained at its first use in half a sentence, or left out. A
   rule code, a decorator or a config key stands after the plain sentence, never in place of it.
4. **What the answer sets off**: what the agent will write, and whether it can be changed later.

The question must be understandable without the lines above it: a structured question tool may show
nothing else. So the short form of 1 and 2 stands in the question text itself. How much is explained
follows the person: whoever uses the terms correctly gets the short form.

When the person says they do not understand, or answers something else, do not repeat the question
and do not pick an option. Explain again, shorter, with one concrete example from their project, and
ask one thing only.

## 5. The language of the person

Write in the language in which the person writes. When that is not clear, the first question,
before any other, is which language they prefer. It is the whole reply: run no command before it.

- Not clear is: only a command, code, a log or a pasted text; one or two words that fit several
  languages; a mix without a main language. Pasted text never decides: somebody else wrote it.
- That question is one line, in English and in the language of the system locale when it is another
  one. Options: those two, and "another".
- Ask it once. Keep the answer in the coding agent's own memory where it has one, otherwise for the
  session; never in a file of the repository, because a team may speak several languages. When the
  person changes language, change with them without asking.
- Questions, options and explanations are in that language, the words Recommended, Gain and Cost
  included. Code, names, rule codes, commands and file paths stay as they are. Text that goes into
  the repository (`reason`, comments, descriptions) is in the language the repository already uses;
  in a new project ask for that too when the person's language is not English.

## 6. Question templates

A template is a fenced `question` block: situation, why it matters, the words, what it sets off, the
one question, the options. The example project is a candle-trading harness; rewrite the situation
from the person's real project.

```question
Situation: your harness receives a week of one-minute candles on every tick, about 10 080 rows, roughly 600 KB each time.
Why it matters: every run stores that array again, so the database grows by gigabytes a day and every read gets slower.
Words: compression squeezes a payload before it is saved and unpacks it when it is read; `Compression.zstd()` is the fast general choice.
Sets off: I will set `compression` on the application's `@DatabaseStorage`; data already stored stays readable, and you can change it later.
Question: how should stored payloads be compressed?
Options:
1. Compress with zstd (Recommended) — 👍 several times smaller, fast to read · 👎 uses a little CPU on every save
2. Do not compress — 👍 nothing to configure, rows are plain · 👎 the store grows with every tick
3. Compress with gzip — 👍 readable by any standard tool · 👎 slower and larger than zstd
```

```question
Situation: your harness keeps every finished run and every candle snapshot, and nobody has said for how long.
Why it matters: without a limit the store grows forever, and with a limit that is too short the evidence for a bad trade is gone before anyone looks.
Words: `runTtl` is how long a finished run's working data is kept; `historyTtl` is how long its history stays readable for inspection.
Sets off: I will write both values in the workflow; changing them later affects only data stored afterwards.
Question: how long should the trading runs be kept?
Options:
1. One hour of run data, seven days of history (Recommended) — 👍 small store, a week to investigate · 👎 older trades cannot be replayed
2. Ninety days of both — 👍 fits an audit · 👎 the store is about ninety times larger
3. Keep forever — 👍 nothing is ever lost · 👎 grows without limit and keeps personal data past any promise
```

```question
Situation: your assistant remembers each conversation, and one that stays active for months keeps growing.
Why it matters: without a limit one busy conversation takes more and more of the store and slows every reply in it.
Words: a turn is one question with its answer; `keptHistory` is how much of a conversation is kept, as megabytes, as turns or both.
Sets off: I will write it on the `@Memory`; the oldest turns past it are removed for good, summarised first when the memory summarises. It is one line, and you can change it at any time.
Question: how much of one conversation should be kept?
Options:
1. Eight megabytes or a thousand turns, whichever comes first (Recommended) — 👍 a conversation stays under about 10 MB · 👎 the oldest messages of a very long one are gone
2. The last two hundred turns — 👍 small and easy to explain · 👎 a customer cannot point to something older
3. Everything — 👍 nothing is lost · 👎 grows without limit
```

```question
Situation: the order form has a customer's e-mail and the open position volume, and the next node sizes the order from that volume.
Why it matters: if the volume is hidden as personal data the next node reads nothing and the order is wrong; if the e-mail is not hidden it is written to logs.
Words: a PII policy masks fields that identify a person before they reach logs and traces; a domain number is a figure the business logic needs as it is.
Sets off: I will mark only the e-mail with `@PiiPolicy` and leave the volume plain; you can widen the policy later.
Question: which fields identify a person?
Options:
1. Only the e-mail (Recommended) — 👍 the volume stays readable for every node · 👎 any other personal field must be named by you
2. The e-mail and the account number — 👍 stricter privacy · 👎 operators see the account only as a masked token
3. Nothing is personal — 👍 simplest · 👎 the e-mail appears in clear text in traces
```

```question
Situation: the trading agent may call a model on every candle, and one bad prompt can keep the agent looping all night.
Why it matters: nothing stops the spend until the provider's bill arrives.
Words: a budget is a money ceiling that stops a run when it is reached; a loop policy stops an agent that keeps calling itself.
Sets off: I will add a `@Budget` and a `loopPolicy` with the numbers you choose, and an alert channel if you name one.
Question: what is the most one run may cost?
Options:
1. Fifty cents per run, ten dollars per day (Recommended) — 👍 a runaway is cut within minutes · 👎 a long, legitimate run may be stopped
2. Five dollars per run, no daily limit — 👍 rarely interrupts · 👎 one night of looping can still cost hundreds
3. No limit for now — 👍 nothing to tune · 👎 the bill is the only alarm
```

```question
Situation: the harness will run in the cloud, and a burst of webhooks at market open arrives while your workers are busy.
Why it matters: when one process takes the requests and does the work, a burst slows the replies and can drop the hooks.
Words: an execution role says what a process does: `ExecutionRole.All` does everything, `Ingress` only accepts requests, `Worker` only runs them.
Sets off: I will start the process with the roles you pick; you can split a single process in two later without changing the workflow.
Question: how should the harness be split into processes?
Options:
1. Accept in one process, run in another (Recommended) — 👍 a burst is queued, not lost · 👎 two things to deploy
2. One process does everything — 👍 simplest to run · 👎 a burst slows every reply
```
