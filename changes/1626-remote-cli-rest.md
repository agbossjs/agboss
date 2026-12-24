---
section: Added
issue: 1626
---

**`--remote` for `agboss holds`, `steer`, `erase`, `snapshots`, `executions export | stats | watch` and `mcp-cli`** (#1626, ADR-0047): the same
commands and envelopes against a running instance's control plane. `agboss mcp-cli --remote <url>` serves only the operator commands,
with the URL and the token read once at its start and never from a call. A call's own process gets them over
its channel, never in its arguments or environment, and refuses (`mcp-cli.remote-missing`) when it was not told them: it never acts on the local
application instead. A server started without `--remote` says on stderr that it ignores a set `AGBOSS_REMOTE_URL`, and so does `agboss run`, which always runs locally. A change that ran while the instance could not write its
audit entry warns on stderr and has `auditDegraded: true` in the envelope. `executions watch` is no longer an MCP tool: it follows an
execution line by line and not in one envelope, so a call of it failed or did not return.
Remote `executions stats` are the figures of the one instance that answered: the text, the result and the `--output` file name the
instance and the period. An application that keeps no execution records answers `records.not-kept` (exit 3) and not an empty export.
`agboss check --stats` and `agboss describe --stats` refuse such a file (`stats.one-instance`) unless `--accept-instance-stats` is given.
`agboss executions list` and `get` say `records.not-kept` too when the application keeps no execution records, locally as well: an
empty answer read as "nothing ran".
A change whose effect is not known is no longer answered as refused: an actor's erasure whose reassignment of a pause failed without a
refusal, and a `steer` whose execution ended while it was recorded and whose directive an agent may have read, answer that the change
may have been made (`mayHaveRun`), and the messages of `app.eraseData` and `app.steer` say so.
A remote's URL with credentials, a query or a fragment, by `--remote` or `AGBOSS_REMOTE_URL`, is refused before the command says or asks
anything, and is not repeated; so is a `--token-env` that is no variable's name. A suggested command names the remote and the
variable or file its token is in, and for a local call the `--profile` and `--application` it was given: the dry run suggested
for an `agboss erase … --profile eu` looked at the default profile's store.
So does the command that answers the next pause of a run, `resumeCommand`; after `agboss pauses answer … --remote` it is that command again,
as `agboss run` goes to no remote.
A pause is reassigned to declared groups remotely too: `POST /pauses/:id/reassign` takes `{ "group": "<id>" }` beside texts in `assignees`, its
audit entries name the groups, and a remote dry run shows a pause's `assigneeGroups` and `assigneeOrgId`.
An erasure that stops at some executions names its open request to a caller who may erase in the tenant: the control plane's error has `jobId`,
the first 100 `executionIds` and their `total`, and `agboss erase … --remote` ends with `erase.trees-failed` (exit 4) and the command that asks for
the request, as a local call does; also when its provenance manifest was streamed.
