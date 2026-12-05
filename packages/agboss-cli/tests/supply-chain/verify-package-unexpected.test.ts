/**
 * #1485 — a verifier that fails in a way of its own, not by rejecting a bundle, is no verdict on the package: the
 * error goes up to the gate, which ends in its own failure, and nothing is sealed.
 */
import { describe, expect, it, vi } from "vitest";
import { locked, ports, recordedRegistry, responseOf } from "./recorded.js";

vi.mock("../../src/supply-chain/sigstore-verify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/supply-chain/sigstore-verify.js")>()),
  verifyBundle: vi.fn(() => {
    throw new TypeError("a bug of the library");
  }),
}));

describe("an unexpected failure of the verifier", () => {
  it("is not taken for a rejected bundle", async () => {
    const { verifyPackage } = await import("../../src/supply-chain/verify-package.js");
    await expect(
      verifyPackage(
        locked("@agboss/core"),
        "https://registry.npmjs.org",
        ports(() => responseOf({})),
      ),
    ).rejects.toThrow("a bug of the library");
    expect(recordedRegistry().urls).toEqual([]);
  });
});
