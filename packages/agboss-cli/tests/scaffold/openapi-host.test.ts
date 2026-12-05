import { describe, expect, it } from "vitest";
import { allowedHostOf } from "../../src/scaffold/openapi-test.js";

describe("the host a generated OpenAPI test opens to the network", () => {
  it.each([
    ["https://pets.example.com/v1/", "pets.example.com"],
    ["http://localhost:8080/api", "localhost"],
    ["https://10.0.0.7/v1", "10.0.0.7"],
    ["https://[::1]/v1", "[::1]"],
  ])("%s is %s", (url, host) => {
    expect(allowedHostOf(url)).toBe(host);
  });

  it.each([
    'https://a"b.example/v1',
    "https://a`b.example/v1",
    "https://a${process.exit(1)}b.example/v1",
    "https://a{b}.example/v1",
    "https://a'b.example/v1",
  ])("%s is refused: its host is never written into generated source", (url) => {
    expect(() => allowedHostOf(url)).toThrow(/not a plain hostname/u);
  });
});
