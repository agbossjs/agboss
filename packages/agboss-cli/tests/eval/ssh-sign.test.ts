import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";
import { sshKeygenOf } from "../../src/eval/ssh-sign.js";

describe("the ssh-keygen that signs is never looked up on PATH (#1467)", () => {
  it("is an absolute path in a system place, whatever PATH holds", () => {
    const before = process.env.PATH;
    process.env.PATH = "/project/node_modules/.bin";
    try {
      const found = sshKeygenOf({});
      expect(isAbsolute(found)).toBe(true);
      expect(found).not.toContain("node_modules");
      expect(existsSync(found)).toBe(true);
    } finally {
      process.env.PATH = before;
    }
  });

  it("takes AGBOSS_SSH_KEYGEN only when absolute: a bare name is refused", () => {
    expect(sshKeygenOf({ AGBOSS_SSH_KEYGEN: "/opt/fido/ssh-keygen" })).toBe("/opt/fido/ssh-keygen");
    expect(() => sshKeygenOf({ AGBOSS_SSH_KEYGEN: "ssh-keygen" })).toThrow(/absolute path/);
    expect(() => sshKeygenOf({ AGBOSS_SSH_KEYGEN: "./node_modules/.bin/ssh-keygen" })).toThrow(
      /absolute path/,
    );
  });
});
