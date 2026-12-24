import type { Clock } from "../infrastructure/clock.js";
import { AwsCredentialSource, type ResolvedAwsAuth } from "./aws-credentials.js";

/**
 * The credential source of code that cannot read the process itself (#1625): a generated OpenAPI client, whose project may
 * not touch `process.env`. The chain of `AwsAuth.iam()` — the process's keys, EKS Pod Identity, IRSA, the ECS task role, the
 * EC2 instance profile, then `roleArn` assumed over them — reads the process's variables here, in the framework, and its
 * requests go through the global `fetch` with the credential timeouts of `AwsCredentialSource`.
 */
export function awsCredentialSourceOf(options: {
  readonly auth: ResolvedAwsAuth;
  readonly region: string;
  /** The application's `Clock`: when keys expire is told by it. The system's when none is given. */
  readonly clock?: Clock | undefined;
}): AwsCredentialSource {
  return new AwsCredentialSource({
    // read at every use: a caller's getter gives the next request the keys of now (#1619)
    get auth() {
      return options.auth;
    },
    region: options.region,
    clock: options.clock,
    environment: process.env,
    fetch: (input, init) => fetch(input, init),
  });
}
