---
section: Added
issue: 1626
---

**An operator may act on a pause assigned to somebody else over the control plane, when granted by name** (#1626, ADR-0047). The
routes that answer or reassign a pause or change its deadline take `anyAssignee: true`, and `agboss pauses … --any-assignee` works with
`--remote`. It needs the capability `override-assignee` beside `operate`. No role gives it, `admin` neither: name it in a service token's
`grants`, in the `grants` of your own authenticator's principal, or map a name of the role claim to it with the OIDC authenticator's
`grantMap`. Without it the answer is `403 control.capability-forbidden`. Both audit entries say that the assignees were overridden and whom
that passed over, the persons by keyed pseudonyms. The grant also lets in an operator of another organisation than the one the pause names or its
channel serves. `anyOrg` stays refused remotely.
