---
section: Added
issue: 1625
---

**`@agboss/core/cloud` and AWS Signature Version 4 in `agboss generate openapi`** (#1625).

- `@agboss/core/cloud` publishes the SDK-free SigV4 of #1618: `signAwsRequest`, `presignAwsUrl`, `amzDateOf`, `AwsCredentialSource` and `awsCredentialSourceOf`, the credential source of an `AwsAuth` outside the framework's own drivers. The root entry still does not load it.
- `agboss generate openapi --auth aws-sigv4`, or an `apiKey` scheme with `x-amazon-apigateway-authtype: awsSigv4`, makes a client that signs each call with it, as the role the process runs as (`AwsAuth.iam()`, `<NAME>_AWS_ROLE_ARN` to assume one) or with the static keys `<NAME>_AWS_ACCESS_KEY_ID`, `<NAME>_AWS_SECRET_ACCESS_KEY` and the optional `<NAME>_AWS_SESSION_TOKEN` when they are set; `<NAME>_AWS_REGION` and `<NAME>_AWS_SERVICE` (default `execute-api`) are plain variables. No key is ever printed.
- `FUZZ_ENV_VARIABLE` (`AGBOSS_FUZZ`) of `@agboss/core/testing`.

**A client of `agboss generate openapi` keeps its credentials out of its errors** (#1625): an API that answers a refused request with the request put the key, the token or
the password into the error of the tool, which goes on to the log and to the model.

- Every scheme: bearer, basic, an API key in a header or in the query, OAuth 2 (the client secret too), OpenID Connect, AWS (the session token and the signature). A
  credential reads `[credential]`, as it was sent, in a URL or in JSON, whichever signs its writer escapes (.NET, Go, PHP); so does a key that `fetch` refuses as a header value.
- The clients that 0.1.3 and earlier generated have this defect. Generate them again, and replace a key that may have reached a log.
