/** #1618 review: a cloud driver's endpoint is https, or http only to this machine. */
import { describe, expect, it } from "vitest";
import { secureEndpointOf } from "../../src/cloud/secure-endpoint.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";

describe("#1618 review: a cloud driver's endpoint", () => {
  it.each([
    "https://bedrock-runtime.us-east-1.amazonaws.com",
    "https://res.openai.azure.com/",
    "http://localhost:4566",
    "http://127.0.0.1:8080/x",
    "http://[::1]/",
  ])("%s is taken", (text) => {
    expect(secureEndpointOf(text, "S").href).toBe(new URL(text).href);
  });

  it.each([
    "http://bedrock.example.com",
    "http://127.0.0.2/",
    "http://localhost.evil.com/",
    "ftp://localhost/",
    "ws://localhost/",
    "localhost:4566",
    "",
  ])("%s is refused, naming the setting and never the URL", (text) => {
    const failure = (() => {
      try {
        secureEndpointOf(text, "THE_SETTING");
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure?.message).toBe(
      "THE_SETTING must be an https URL (http only to localhost, 127.0.0.1 or [::1])",
    );
  });
});
