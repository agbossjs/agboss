---
section: Fixed
issue: 1606
---

**A test without `allowNetwork` can no longer reach the network while another call of its runner is
still running** (#1606): the network guard counted its holders as a set, so one runner's policy, held
by two overlapping calls, was dropped by the first call to end; once the other runner's calls had ended
too the guard was lifted and `fetch` / `node:http(s)` of a still-running call went out unchecked. Every
call now holds the guard for its own lifetime (a count per policy, a release that acts once), and a request
whose test is unknown — two `testWith` tests running at once, a timer a finished test left — gets no
test's hosts, only a loopback server's that a test started (before, the hosts of every running test).
A `testWith` test's body, which runs outside its own async scope, still answers to its test while that
test runs alone. Migration: none; a `test.concurrent` body that fetched a host only its own
`allowNetwork` opens is now blocked — make the request inside `app` calls, or run those tests in sequence.
