---
section: Fixed
issue: 899
---

**The built-in image redactor tells its model the unit of a region** (#899): the prompt asked for "fractions of the image" and named no range, so
`google/gemini-2.5-flash-lite` often answered on its own 0 to 1000 scale, and the redaction of such a photo always failed. Both looks now name the range,
0 to 1, and refuse pixels and a 0 to 1000 scale. An answer on another scale still fails the redaction: it is never converted by a guess. No migration.
