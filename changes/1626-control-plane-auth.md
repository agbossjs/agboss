---
section: Added
issue: 1626
---

**The authentication and RBAC of the remote control plane** (#1626, ADR-0047, part 1 of 4): `OidcJwtControlPlaneAuthenticator`
(an OIDC access token verified against the issuer's JWKS with `node:crypto`: asymmetric algorithms only, `iss`, `aud`, `exp`,
`nbf`, a clock tolerance on the `Clock`, a bounded key cache with a throttled renewal on an unknown `kid`),
`StaticBearerControlPlaneAuthenticator` (service tokens compared in constant time), the branded `ControlPlaneAuthResult` with a
`ControlPlanePrincipal` that fails closed, and `effectiveCapabilitiesOf` (`viewer`, `operator`, `eraser`, `admin`; an `eraser`
reads and erases, it never operates). The listener, the routes and `agboss --remote` follow in the next parts.
