---
section: Fixed
issue: 1609
---

**A priced call of an undo is counted, and never refused** (#1609). A call with `costPerCall` made by an automatic undo was
recorded without the budgets it counts in: while its outcome was unknown nobody saw it reserved, and its price was lost when
`app.settleOutboundCall` said it was carried out and the undo did not run again. A side path's undo action and the reaction to
`LimitError.Budget` were refused such a call with `LimitError.Budget`, though no budget holds these steps back: the side
path failed. Both now make the call; its price is reserved while the outcome is unknown and booked once. An embeddings batch
in those steps is no longer refused for its worst case, and a remote call from them no longer claims the $0 that is left. What
an undo spends counts the moment it is reported, not when the whole undo ends: until then another execution or a parallel
branch could pay with money already spent. A price that is only reserved no longer stops the calls in flight of parallel
branches; money spent does.
