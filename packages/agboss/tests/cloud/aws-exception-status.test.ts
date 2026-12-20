/** #1618 AC5: an AWS exception type as the HTTP status a retry, a fallback and the breaker read. */
import { describe, expect, it } from "vitest";
import { statusOfException } from "../../src/cloud/aws-exception-status.js";

describe("#1618 AC5: AWS exception types", () => {
  it("each exception type is the HTTP status it means; a type it does not know is the server's", () => {
    for (const [type, status] of [
      ["validationException", 400],
      ["accessDeniedException", 403],
      ["ExpiredTokenException", 403],
      ["resourceNotFoundException", 404],
      ["modelTimeoutException", 408],
      ["throttlingException", 429],
      ["ThrottlingException:http://internal.amazon.com/coral/", 429],
      ["modelNotReadyException", 429],
      ["serviceQuotaExceededException", 429],
      ["modelErrorException", 424],
      ["modelStreamErrorException", 500],
      ["internalServerException", 500],
      ["serviceUnavailableException", 503],
      ["somethingNewException", 500],
    ] as const)
      expect(statusOfException(type), type).toBe(status);
  });

  it.each([
    ["UnrecognizedClientException", 403],
    ["InvalidSignatureException", 403],
    ["TooManyRequestsException", 429],
    ["ModelStreamErrorException", 500],
    ["InternalServerException", 500],
    ["ThrottlingException:http://x", 429],
  ])("%s is %i", (type, status) => {
    expect(statusOfException(type)).toBe(status);
  });

  it("an exception's suffix is dropped only at the end of its name", () => {
    expect(statusOfException("exceptionvalidation")).toBe(500);
    expect(statusOfException("validationException")).toBe(400);
  });
});
