---
section: Fixed
issue: 1461
---

**A failover to a declared fallback is no snapshot mismatch** (#1461): under an attested build whose slot seals a
`modelSnapshot`, an answer of the provider's `fallback` was compared with the primary's snapshot, so an ordinary
failover discarded the answer and held the execution. The build manifest now seals each slot's fallback chain
(`fallbackChain`: provider and model of each hop), and an answer is compared with the hop that gave it; one from a
provider or model outside the sealed chain is still held. The manifest's `formatVersion` is 2: build and attest again
with this version (`agboss gate run <trigger>`). A manifest of format 1 stops the start of a profile the gate attests, and
its message says what to run; `AGBOSS_UNATTESTED_START_REASON` does not let it through.
