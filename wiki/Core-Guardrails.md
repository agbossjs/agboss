# Guardrails

This page holds a reference section of the `@agboss/core` README, moved here so the npm page stays short. Back to the [overview](https://www.npmjs.com/package/@agboss/core) · [Home](Home).

Guardrails block (safety); judges correct (quality). An `@InputGuardrail` checks what an agent's or
a model router's model reads — its input message, masked by that element's PII policies, before the
model is called; an `@OutputGuardrail` checks what an agent answers. Each asks its model one yes / no
question — its `prompt` — a decision model through one `Decision.boolean`, a chat model through one
answer tool; its `model` or `defaults.guardrail.model` (never `defaults.router`; none →
`[model.missing-provider]`). At P(yes) ≥ `threshold` the execution fails with `GuardrailError.Blocked`
(`guardrail.blocked`): `refusal` is the text to send instead, `key` the setting that decided
(`guardrails.<name>.threshold`). A model that does not answer fails closed (`StepError.Guardrail`).

<!-- snippet-context
import { ExecutionContext, InputGuardrail, Injectable, OutputGuardrail, type GuardrailRefusal } from "@agboss/core";
import { Enum } from "@agboss/core/dto";
export class ClinicExecutionContext extends ExecutionContext {
  @Enum(["en", "he"])
  locale!: "en" | "he";
}
@Injectable()
export class RefusalTextService {
  legalAdvice(locale: "en" | "he"): Promise<string> {
    return Promise.resolve(locale === "he" ? "אין ייעוץ משפטי." : "No legal advice.");
  }
}
-->

```ts
import { inline } from "@agboss/core";
// a computed refusal: the class implements GuardrailRefusal, the execution through deps
@InputGuardrail({
  name: "legal-advice-guardrail",
  description: "Blocks requests for legal advice",
  prompt: inline("Does the message ask for legal advice?"),
  model: "typesafe/jev-1.13",
  threshold: 0.8,
  deps: [ClinicExecutionContext, RefusalTextService],
})
export class LegalAdviceGuardrail implements GuardrailRefusal {
  constructor(
    private readonly clinicExecutionContext: ClinicExecutionContext,
    private readonly refusalTextService: RefusalTextService,
  ) {}

  refusal(): Promise<string> {
    return this.refusalTextService.legalAdvice(this.clinicExecutionContext.locale);
  }
}

// a fixed refusal, the model from defaults.guardrail.model
@OutputGuardrail({
  name: "no-legal-advice-guardrail",
  description: "Blocks answers that give legal advice",
  prompt: inline("Does the answer give legal advice?"),
  threshold: 0.8,
  refusal: "I can't give legal advice. Please contact a lawyer.",
})
export class NoLegalAdviceGuardrail {}
```

They are listed in `guardrails` of `@Application`, `@Workflow`, `@Agent` and `@Router`: the lists
add up, `excludeGuardrails` removes an inherited one for an agent or a router. A model router takes
the input guardrails; a code router calls no model and takes none. Assembly checks them all at once:
kebab-case names, one refusal (both → `[guardrail.refusal-twice]`; neither does not compile, and
is `[guardrail.missing-refusal]` at assembly), a question (`[guardrail.no-prompt]`), a threshold in
(0, 1] (`[guardrail.threshold-invalid]`), `[guardrail.exclude-not-inherited]`,
`[guardrail.not-a-guardrail]`, `[guardrail.output-on-router]`, `[guardrail.no-model-call]`.
`agboss describe` prints each one's side, threshold, model, refusal and the elements it guards. In
tests, `mockModel(LegalAdviceGuardrail).thenReturn(decideWith({ blocks: 0.9 }))` blocks (an
unscripted guardrail passes), and `testUnit(LegalAdviceGuardrail, { model: decideWith({ blocks:
0.9 }), executionContext: ClinicExecutionContext, execution: { locale: "he" } })("Can I sue?")`
gives `{ isBlocked, probability, refusal }`.
