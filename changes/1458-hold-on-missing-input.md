---
section: Added
issue: 1458
---

**A required input without a value, and a restored value that no longer fits its DTO, hold the execution instead of running the step on wrong data** (#1458, ADR-0040): when a node is about to run and a required field of its input has no value in the path scope — a deployment continued an execution under a changed program, or the analyser has a bug — the step is stopped before any of its code and any model call (`RequiredInputMissingError`, naming the node, the field and the producers the analysis expected, never a value). It passes through the step as it is, is not retried and no `.onError` takes it (`execution.hold` is a no-handler code); the pass ends with the tree held (`holdReason` `required-input-missing`). A tree continued under another `configHash` than the one that wrote its checkpoint has the path-scope values the nodes read checked against their DTOs before any node reads them (`RestoredValueInvalidError`: the slot, the DTO and the failing fields by path — never a value, never repaired); a mismatch holds the tree (`restored-value-invalid`, `heldByBuildId` the build's `configHash`). Inside one configuration nothing here fires.
