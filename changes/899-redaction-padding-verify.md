---
section: Fixed
issue: 899
---

**The built-in image redactor leaves no edge of a number visible** (#899): a vision model's boxes are often a little short or thin, and 10 % of a box could not close a gap, so the first or last digits of an ID could stay readable on a redacted KYC photo. A region is now padded by 20 % of its width (at least 0.75 of its height, up to 5 % of the image) and by 65 % of its height (up to 6 % of the image), and the model is told to cover every glyph of a datum. No migration.

**`verifyRedaction`: a second look at a redacted image** (#899): `ModelFiles.of({ verifyRedaction: true })` (or `defaults.files.verifyRedaction`) makes the built-in redactor ask its model about the painted copy and fail the step with `StepError.FileMaskingFailed` when anything is still found. Off by default; it doubles the redaction's model calls (both billed under `files:redactor`, the budget checked before the second). `RedactionResult` gains an optional `usages`.
