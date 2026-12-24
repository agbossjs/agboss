---
section: Breaking
issue: 1619
---

**An A2A message is sent again only to an agent you declare an AGBoss application, and only signed** (#1619): after a send of unknown outcome (a timeout, a
5xx, a `401`) the client trusted the agent's own card, whose mesh extension declares how long it deduplicates a `messageId` (#809). A card is the agent's
own claim, and an AGBoss agent knows a message again only by its caller's owner: a caller that names none, such as an anonymous one or a tenant's key, was run
twice. So two things are needed beside the card, as for an MCP server: `target: { application: "billing-application" }` in `@A2AAgent` (`contract: { application }`
of a client built by hand), and a signature, `@Mesh({ signingKey })` with a key the agent lists. Without them the message goes out once and the call ends as
`OutboundCallError.Unreconciled`, which says what is missing. The price: an unsigned caller loses its resends, also where the agent's authenticator names a
stable owner, for the client cannot know that. A declared agent has to take part in the mesh, or the call is
refused before it is sent; `mesh: A2AMesh.IfSupported` lifts that alone, and gives an unsigned call no resend. A message whose resends rest on the
signature leaves signed or not at all: one that cannot be signed fails as `A2AError.Unavailable` with `sent: false`.
