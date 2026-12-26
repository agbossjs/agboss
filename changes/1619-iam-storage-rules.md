---
section: Added
issue: 1619
---

**IAM database URL checks and describe output** (#1619 AC5): assembly (`agboss check`) and resolved storage settings at startup (`StoreError.SettingsInvalid`) fail closed when a storage driver with an IAM `DatabaseAuthProvider` (`settings.auth`) embeds a static password in its `url` (`[storage.iam-url-has-password]`) or disables TLS when `auth.requiresTls` is true (`[storage.iam-tls-required]`: `sslmode=disable`, `ssl=false`, `ssl=0`, `tls=false`, `tls=0`, or `redis://`), without ever quoting the URL or password. `configureEnv` profile overrides of `url` are also checked during assembly. `agboss describe` appends the driver's IAM auth mode (`auth.describes`) to the storage line when not already present.
