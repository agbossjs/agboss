/**
 * Review 0.1.4 M-5 (spec answer Q1): a Bedrock driver whose `auth` was left out, on a machine with no cloud
 * workload's credential hints, whose instance metadata service has never answered in this process and does not
 * answer now, has no credentials at all — a configuration error (`ConfigError.CredentialsUnavailable`), never an
 * outage that fails over to the fallback and hides it; said once in the framework's log. Auth set explicitly,
 * a workload hint, or a metadata service that answered once: the same silence is an outage, as before. The
 * process-wide memory of an answer is why the case of an answer runs last.
 */
import { describe, expect, it } from "vitest";
import {
  AwsCredentialSource,
  type DriverCredentialSourceOptions,
} from "../../src/cloud/aws-credentials.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { HumanMessage } from "../../src/langchain-adapter/index.js";
import { BedrockDriver } from "../../src/models/bedrock/bedrock-drivers.js";
import { driverHandlerOf } from "../../src/models/model-driver.js";
import { PromptCaching, Reasoning } from "../../src/models/index.js";
import { credentialsJson, isoIn, newClock, on, routed } from "./cloud.fixture.js";

/** A log that keeps what it is told. */
function keptLog(): { log: FrameworkLog; warned: string[] } {
  const warned: string[] = [];
  const log: FrameworkLog = {
    info: () => undefined,
    warn: (code, message) => warned.push(`${code}: ${message}`),
    error: () => undefined,
  };
  return { log, warned };
}

/** A metadata service that never answers: the network refuses every request. */
const unreachable: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));

function sourceOf(options: {
  readonly defaulted: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly log?: FrameworkLog;
}) {
  const given: DriverCredentialSourceOptions = {
    auth: { kind: "iam" },
    isAuthDefaulted: options.defaulted,
    region: "us-east-1",
    environment: options.environment ?? {},
    fetch: options.fetch ?? unreachable,
    clock: newClock(),
    log: options.log,
  };
  return new AwsCredentialSource(given);
}

describe("review 0.1.4 M-5: no credentials anywhere is a configuration error", () => {
  it("auth left out, no hint, no metadata service: CredentialsUnavailable naming what to set, warned once per process", async () => {
    const { log, warned } = keptLog();

    const first = await sourceOf({ defaulted: true, log })
      .credentials()
      .catch((error: unknown) => error);
    const second = await sourceOf({ defaulted: true, log })
      .credentials()
      .catch((error: unknown) => error);

    expect(first).toBeInstanceOf(ConfigError.CredentialsUnavailable);
    expect(first).not.toBeInstanceOf(ModelProviderFailureError);
    expect((first as Error).message).toContain("AwsAuth");
    expect((first as Error).message).toContain("AWS_ACCESS_KEY_ID");
    expect(second).toBeInstanceOf(ConfigError.CredentialsUnavailable);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^model-provider\.credentials-unavailable: /);
  });

  it("auth set explicitly to AwsAuth.iam(): the silence is an outage that fails over", async () => {
    const failure = await sourceOf({ defaulted: false })
      .credentials()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ModelProviderFailureError);
  });

  it.each([
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "IDENTITY_ENDPOINT",
    "AZURE_FEDERATED_TOKEN_FILE",
    "GCE_METADATA_HOST",
    "KUBERNETES_SERVICE_HOST",
  ])("%s set: a cloud workload — the silence is an outage", async (hint) => {
    // the AWS hints send the chain elsewhere before the metadata service; the others reach it and are read there
    const environment: NodeJS.ProcessEnv = { [hint]: "x" };
    const failure = await sourceOf({ defaulted: true, environment })
      .credentials()
      .catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(ConfigError.CredentialsUnavailable);
  });

  it.each([
    ["auth left out", BedrockDriver({ region: "us-east-1" }), true],
    [
      "auth set to AwsAuth.iam()",
      BedrockDriver({ region: "us-east-1", auth: AwsAuth.iam() }),
      false,
    ],
  ] as const)(
    "a BedrockDriver with %s, off any cloud: the call fails with no credentials (%s), its log told",
    async (_case, driver, unavailable) => {
      const { log } = keptLog();
      const handler = driverHandlerOf(driver);
      const request = {
        settings: { model: "anthropic.claude-sonnet-4-20250514-v1:0", maxTokens: 10 },
        reasoning: Reasoning.off(),
        promptCaching: PromptCaching.off(),
        connection: {
          provider: "bedrock-test",
          baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
          apiKey: undefined,
          parameters: { region: "us-east-1" },
          environment: {},
          log,
          fetch: unreachable,
          send: unreachable,
        },
      };

      const failure = await handler
        .chat?.(request)
        .invoke([new HumanMessage("hi")])
        .catch((error: unknown) => error);

      expect(failure instanceof ConfigError.CredentialsUnavailable).toBe(unavailable);
    },
  );

  it("a metadata service that answered once in this process: its silence later is an outage", async () => {
    const clock = newClock();
    const answering = routed(
      on("PUT", "http://169.254.169.254/latest/api/token", () => new Response("session")),
      on("GET", "http://169.254.169.254/latest/meta-data/iam/security-credentials/", (asked) =>
        asked.url.endsWith("/")
          ? new Response("instance-role\n")
          : Response.json(credentialsJson("EC2KEY", isoIn(clock, 3600))),
      ),
    );
    expect(
      (await sourceOf({ defaulted: true, fetch: answering.fetch }).credentials()).accessKeyId,
    ).toBe("EC2KEY");

    const failure = await sourceOf({ defaulted: true })
      .credentials()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ModelProviderFailureError);
  });
});
