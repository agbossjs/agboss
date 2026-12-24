---
section: Breaking
issue: 1619
---

**An A2A message is sent again only to an agent you declare an AGBoss application** (#1619): after a send of unknown outcome (a timeout, a 5xx, a `401`)
the client trusted the agent's own card, whose mesh extension declares how long it deduplicates a `messageId` (#809). A card is the agent's own claim, and a
second send may be a second payment, so your declaration is needed as well: `target: { application: "billing-application" }` in `@A2AAgent`, or
`contract: { application }` of a client built by hand, as an MCP server already needs it. Without it the call ends as `OutboundCallError.Unreconciled`, which
says what to declare. A declared agent has to take part in the mesh: set `mesh: A2AMesh.IfSupported` where that is not required.
