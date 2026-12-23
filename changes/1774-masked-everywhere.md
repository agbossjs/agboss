---
section: Security
issue: 1774
---

**What observers, traces, logs and records show is masked wherever a value keeps it** (#1774, review 0.1.4):

- An object's keys, the fields of class instances, the entries of a `Map` and a `Set`, and an error's message, stack, cause and
  fields go through the policies; an object with a `toJSON` is shown as what it writes. Keys that become the same are kept apart
  (`<email>`, `<email>#2`). Bytes are shown as `[binary N bytes]`, a value that cannot be read as
  `<masked: the PII mask failed>`.
- A value of every built-in kind is found right after an escape of JSON or code (`\n`, `\t`, `\"`, `\u000a`, `\x0a`, escaped once or more) and
  between the underscores of markdown, in whole text and in the stream: a tool's result written as JSON is masked, or refused, as
  the same text is. An address after an escape leaves the escape whole, so masked JSON still parses.
- Each object of a value is read once, however many ways lead to it: an object inside itself is `[Circular]`, one that throws when it is
  read is `<masked: the PII mask failed>`, and so is what comes after the first 100,000 objects. An event whose mask fails is
  told to the log (`observer.failed`); it never replaces the execution's own error.
- Of two values that overlap, the longer is masked whole, and what it leaves uncovered of the other is masked too. A blocked value
  refuses the call whatever covers it, and a value shown in part (`keepLast`) that overlaps another one is masked whole. The digits of a
  card, an IBAN or the like are no phone number to a phone rule.
- A project's detector whose answer is no list of ranges inside the text failed: `<masked: the PII mask failed>`, and
  `PiiError.DetectionFailed` at the model boundary.
- The address and the name of a file block in a model's message are masked, its bytes shown as `[file bytes]`; a function is `[function]`.
- A password waits in the stream until a whitespace follows it, and is found after a name said twice (`password: password: …`).
- A line of the framework's log is `<masked: the PII mask failed>` when a project's detector answers with a promise, throws or
  breaks its `maxMatchLength`: such a detector cannot tell it at once. The entry's code, execution and tenant stay.
- `PiiKind.Email` reads a long run of letters and digits once; its time grew with the square of the run's length.

**Migration:** an observer that compared an event's error or class instance by identity gets a masked copy of the same class. The copy has
no private state (`#field`): a getter or a method that reads it throws. `status`, `statusCode`, `statusText`, `statusMessage`, `ok`,
`code`, `type`, `url`, `method` and `redirected` given by a getter are kept as plain fields (`error.response.status` can be read); read
anything else before the event. An error's fields that are not listed, and what its class's getters give, are own fields of the copy.
A project's detector is asked about the keys of a project's own data too: while it is stuck or fails, every key that is neither the
framework's nor a DTO's is the placeholder. An event's functions are no longer callable.
