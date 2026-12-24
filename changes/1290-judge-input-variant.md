---
section: Breaking
issue: 1290
---

**A judge's input has no `variant`** (#1290): `JudgeInput` held the class of the answer twice, as `variant` and as the
class `output` is an instance of. The second one stays, for an agent's judge, an eval suite's judge and `testUnit(Judge)`
alike. Migration: `input.output instanceof OfferDto` in place of `input.variant === OfferDto`, and leave `variant` out of
the input of `testUnit(Judge)`, which finds the class of a `oneOf` output or of a list's item by its strict schema.
