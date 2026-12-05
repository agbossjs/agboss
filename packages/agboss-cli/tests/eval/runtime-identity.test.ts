/** #863: what a baseline's run was made on besides the surfaces: the core version and the lockfile's digest, the same on every OS. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runtimeIdentityOf } from "../../src/eval/runtime-identity.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const folder = (): string => {
  const root = mkdtempSync(join(tmpdir(), "runtime-identity-"));
  roots.push(root);
  return root;
};

describe("runtimeIdentityOf", () => {
  it("digests the lockfile with the line ends of every OS read as one", () => {
    const unix = folder();
    const windows = folder();
    writeFileSync(join(unix, "package-lock.json"), '{\n  "a": 1\n}\n');
    writeFileSync(join(windows, "package-lock.json"), '{\r\n  "a": 1\r\n}\r\n');

    expect(runtimeIdentityOf(unix).lockfileDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(runtimeIdentityOf(windows).lockfileDigest).toBe(runtimeIdentityOf(unix).lockfileDigest);
  });

  it("another lockfile text is another digest", () => {
    const one = folder();
    const two = folder();
    writeFileSync(join(one, "package-lock.json"), '{ "a": 1 }');
    writeFileSync(join(two, "package-lock.json"), '{ "a": 2 }');

    expect(runtimeIdentityOf(one).lockfileDigest).not.toBe(runtimeIdentityOf(two).lockfileDigest);
  });

  it("finds a workspace's lockfile at the repository root above it, and leaves the digest out when there is none", () => {
    const repo = folder();
    mkdirSync(join(repo, "apps", "desk"), { recursive: true });
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");

    expect(runtimeIdentityOf(join(repo, "apps", "desk")).lockfileDigest).toBe(
      runtimeIdentityOf(repo).lockfileDigest,
    );
    expect(runtimeIdentityOf(folder()).lockfileDigest).toBeUndefined();
  });

  it("names the @agboss/core the project resolves", () => {
    expect(runtimeIdentityOf(folder()).coreVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});
