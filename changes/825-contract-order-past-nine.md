---
section: Added
issue: 825
---

**The store contracts notice a listing ordered by the text of its ids** (#825, #935): new cases write twelve outbound calls, pauses and execution records and expect them in the order written, page by page, so a store that puts 10 before 2 fails. The cases written before had at most six rows and passed such a store. A store of your own that numbers its rows and compares the numbers as text will fail these cases after the update: order by the number. The contracts cannot choose a store's ids, so keep a regression test of your own that starts just below 10.
