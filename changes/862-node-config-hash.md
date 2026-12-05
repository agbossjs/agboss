---
section: Changed
issue: 862
---

**The `configHash` of a node's eval report is the node's source digest** (#862, #1466): `agboss eval run` on a suite of one node (`@EvalSuite({ target })`) puts the digest of the node's source with the closure of the project symbols it uses in `configHash`, in place of the hash of its kind and name — so a baseline and a cache bind to the code that ran, not to its name. The CLI's analyzer computes it and passes it in (`NodeRunOptions.componentDigest`, internal); a run given none (a programmatic one) keeps the kind-and-name hash.
