---
section: Fixed
issue: 1689
---

**The retention sweep ends and collects only the application's own trees** (#1689). Where two applications share a lease store but not
their records or files, the sweep of one could end a waiting tree of the other, or remove the row an erasure finds its files by. It now
goes by the build identity in its own records; a row it cannot prove to be its own stays, and `onTtlSweep` counts those (`notOurs`). A
renamed or retired application therefore leaves its rows: see "Two applications on one lease store". A sweep also reads full pages of
rows, and one that the budget stopped is counted as behind (`retention.sweep-budget-saturated`) even when it removed only a few.
A sweep that
dies while it asks the stores no longer leaves its tree marked: the next one lifts the mark, also while an erasure is open. **For store
authors:** a lifted mark stays behind as a negative number and a collected tree has `0` (`fence_collected >= 0` means gone); an id closed as unused keeps `-1` as its last token, and the GC's question about it carries `isUnused`;
`BuildStore.unrecordedBuilds` is new and optional.
