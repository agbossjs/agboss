---
section: Added
issue: 1625
---

**`@agboss/core/cloud` and AWS Signature Version 4 in `agboss generate openapi`** (#1625).

- `@agboss/core/cloud` publishes the SDK-free SigV4 of #1618: `signAwsRequest`, `presignAwsUrl`, `amzDateOf` and `AwsCredentialSource`. The root entry still does not load it.
- `agboss generate openapi --auth aws-sigv4`, or an `apiKey` scheme with `x-amazon-apigateway-authtype: awsSigv4`, makes a client that signs each call with it, from the secrets `<NAME>_AWS_ACCESS_KEY_ID`, `<NAME>_AWS_SECRET_ACCESS_KEY` and the optional `<NAME>_AWS_SESSION_TOKEN`; `<NAME>_AWS_REGION` and `<NAME>_AWS_SERVICE` (default `execute-api`) are plain variables. No key is ever printed.
- `FUZZ_ENV_VARIABLE` (`AGBOSS_FUZZ`) of `@agboss/core/testing`.
