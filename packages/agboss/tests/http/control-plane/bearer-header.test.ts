/**
 * #1626: the `Authorization` header of a control-plane request — one `Bearer <token68>`, nothing else.
 */
import { describe, expect, it } from "vitest";
import { bearerTokenOf } from "../../../src/http/control-plane/bearer-header.js";
import { requestWith } from "./jwt-fixture.js";

const read = (...raw: string[]) => bearerTokenOf(requestWith(...raw).http);

describe("#1626: bearerTokenOf", () => {
  it("takes the token of one header, the scheme in any case", () => {
    expect(read("Authorization", "Bearer abc.DEF-1_2~3+4/5==")).toEqual({
      token: "abc.DEF-1_2~3+4/5==",
    });
    expect(read("AUTHORIZATION", "bearer abc")).toEqual({ token: "abc" });
  });

  it("is none for a request with no Authorization header, whatever else it holds and whatever a value says", () => {
    expect(read()).toBe("none");
    expect(read("X-Other", "Bearer abc")).toBe("none");
    expect(read("X-Other", "Authorization")).toBe("none");
    expect(read("X-Other", "y", "Accept", "authorization")).toBe("none");
  });

  it("is invalid when the header is repeated, in any case, or has no value", () => {
    expect(read("Authorization", "Bearer a", "Authorization", "Bearer a")).toBe("invalid");
    expect(read("Authorization", "Bearer a", "authorization", "Bearer b")).toBe("invalid");
    expect(read("X", "y", "Authorization", "Bearer a", "AUTHORIZATION", "Bearer a")).toBe(
      "invalid",
    );
    const request = requestWith("Authorization", "Bearer a");
    request.http.headers.authorization = undefined;
    expect(bearerTokenOf(request.http)).toBe("invalid");
  });

  it.each([
    "Basic abc",
    "Bearer",
    "Bearer ",
    "Bearer  abc",
    " Bearer abc",
    "Bearer abc ",
    "Bearer a b",
    "Bearerabc",
    "abc",
    "Bearer ab!c",
    "Bearer !abc",
    "Bearer abc!",
    "Bearer =abc",
    "Bearer a=b",
    "Bearer a\u0001",
    "Bearer ä",
  ])("refuses %j", (value) => {
    expect(read("Authorization", value)).toBe("invalid");
  });
});
