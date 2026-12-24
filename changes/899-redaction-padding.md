---
section: Fixed
issue: 899
---

**The built-in image redactor covers more of a number's edges** (#899): a vision model's boxes are often a little short or thin, and 10 % of a box could not close a gap, so the first or last digits of an ID could stay readable on a redacted KYC photo. A region is now padded by 20 % of its width (for a short region at least 0.75 of its height, both as shares of the image and up to 5 % of its width: in pixels less than that on a portrait photo, more on a landscape one) and by 65 % of its height (up to 6 % of the image), and the model is told to cover every glyph of a datum. It is still a guardrail, not a guarantee: a box much too short can leave digits readable. No migration.
