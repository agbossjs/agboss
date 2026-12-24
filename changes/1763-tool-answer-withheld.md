---
section: Fixed
issue: 1763
---

**A tool that ran is not run again because something failed on its answer** (#1763): a PII detector, a hook after the
tool, a guardrail or a file that failed on a tool's answer failed the step, so its retry or the step behind its
`.onError` did the work — a payment — a second time. The step now goes on and the answer is withheld: the model reads
that the tool has run, why (one word, `ToolAnswerWithheldReason`) and that it must not call again, and the record, the
events, the spans and the searches have `<withheld: the tool ran, its answer could not be made ready>` in its place. Its files are never written to the store. It is told by the log
(`tool.answer-withheld`, an error with the tool's name), by the audit log (`ExecutionAuditEventKind.ToolAnswerWithheld`,
`pii.tool-answer-withheld`, with a hash of the call's id), by the observer hook `onToolAnswerWithheld` and by the counter
`agboss.instance.pii.tool_answers_withheld`.

**What changes for your code:**

- **an after hook that throws no longer stops the step.** A tool interceptor's `@AfterTool`, `afterAnyTool` or error hook
  that throws, or gives something that is not the tool's output (a `ToolCallDecision` too), failed the step with
  `StepError.Agent`; now the answer is withheld from the model, the step goes on and an error is logged. To refuse a call,
  decide before the tool runs: a `@BeforeTool` or `beforeAnyTool` hook with `ToolCallDecision.block(reason)`. The error hooks can
  block as before. Code that must end the run after an answer cancels its thread (`app.cancel`);
- a tool that has run and whose output does not fit its output DTO is no `Tool error: invalid output` for the model any more, which invited
  a second call: the answer is withheld and the log says where it does not fit. An input that does not fit is a tool error as before;
- the after hooks read a tool's large files inline: they go to the file store once the answer is cleared;
- a guardrail that cannot decide on a tool's files, and a tool's file over the agent's limits, withhold the answer; files
  that cannot be read again when a turn's results are put together are left out, and the model reads that;
- **a file that the framework cannot take withholds the answer too.** A tool that gave a file over the inline cap with no file
  store listed, or a file that does not match its digest, was told to the model as a tool error, so the model could call the
  tool, and repeat its effect, again. The log and the record say what to change. An MCP server's answer that does not fit its
  declared output now tells the model that the call has run;
- **a refused answer and a timeout say what became of the call.** When a `block` rule or an input guardrail refuses a tool's answer, the
  model reads that the tool HAS run and must not be called again, and no longer what the rule found; after a tool's timeout it reads that
  the tool may have run. A guardrail that cannot decide leaves the decisions of the guardrails before it on the record.

A detector that fails on what comes in, or on a tool's arguments, refuses the call as before, and so does a before hook that throws.
A project's own `ExecutionAuditLogRepository` has to keep the new kind of row; `executionAuditLogContract` checks it.
