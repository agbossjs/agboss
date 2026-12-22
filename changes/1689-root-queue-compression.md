---
section: Added
issue: 1689
---

**Compression of the root queue's payload and a `compression` override per profile** (#1689, part 2 of #1661): `@DatabaseStorage({ compression })`
now also compresses the payload of a root queued with `app.enqueue`, before it is sealed (`compress → encrypt`); the worker that claims the row
runs exactly the input that was queued. A payload under the codec's `minBytes` is stored as before, so rows of 0.1.3 read unchanged; a row keeps its codec id beside the
payload, and a worker with no decoder for it skips the row and the later rows of its thread (logged, and counted by
`agboss.instance.roots.codec_skipped`) until `@DatabaseStorage({ unknownCodecWait })` (default ten minutes), then its root ends
`failed` with `queue.codec-unknown`; a payload past `maxDecompressedBytes` ends its root `failed` (recorded, never retried); `app.enqueue` refuses a payload past the limit up front with `StoreError.PayloadTooLarge` (only when a compressor is set). A profile sets
`compression` and `additionalDecoders` per `@DatabaseStorage` in `defineConfig({ databaseStorages: { name: { compression } } })` (`Compression.none()`
switches the declared one off, so `dev` stays plain JSON); a `.config.yaml` refuses them.
