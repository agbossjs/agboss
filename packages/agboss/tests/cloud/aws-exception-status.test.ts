/** #1618 AC5: an AWS exception type as the HTTP status a retry, a fallback and the breaker read. */
import { describe, expect, it } from "vitest";
import { exceptionTypeOf, statusOfException } from "../../src/cloud/aws-exception-status.js";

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
      ["modelStreamErrorException", 424],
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
    ["ModelStreamErrorException", 424],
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

describe("#1609: the exception type of an error answer", () => {
  const typeOf = (header: string | undefined, body: unknown) =>
    exceptionTypeOf(new Headers(header === undefined ? {} : { "x-amzn-errortype": header }), body);

  it.each<[string, string | undefined, unknown, string | undefined]>([
    ["its header, before its body", "Slow:http://x#y", { __type: "Bad" }, "Slow"],
    ["its header without the namespace", "com.amazon#Slow:http://x", undefined, "Slow"],
    ["its body where it has no header", undefined, { __type: "com.amazon#Bad:http://x" }, "Bad"],
    ["its body under an empty header", "", { __type: "Bad" }, "Bad"],
  ])("is the name in %s", (_what, header, body, type) => {
    expect(typeOf(header, body)).toBe(type);
  });

  it.each([[{ __type: 5 }], [{}], [null], [undefined], ["text"]])(
    "is none for a body that names none: %j",
    (body) => {
      expect(typeOf(undefined, body)).toBeUndefined();
    },
  );
});
