/**
 * #1485 — where every package of the scope is built: the table the CLI carries. A project cannot change it, and a
 * change of it is a change of who may sign a framework package, so each row is pinned.
 */
import { describe, expect, it } from "vitest";
import { originOf } from "../../src/supply-chain/framework-provenance.js";

const CORE = "https://github.com/agbossjs/agboss";
const RELEASE = ".github/workflows/release.yml";

describe("the table of origins", () => {
  it.each([
    ["@agboss/core", CORE, RELEASE, ""],
    ["@agboss/cli", CORE, RELEASE, ""],
    ["@agboss/langfuse", CORE, ".github/workflows/release-langfuse.yml", "langfuse-"],
    ["@agboss/skills", CORE, ".github/workflows/release-skills.yml", "skills-"],
    ["@agboss/postgres", "https://github.com/agbossjs/postgres", RELEASE, "postgres-"],
    ["@agboss/mongodb", "https://github.com/agbossjs/mongodb", RELEASE, "mongodb-"],
    ["@agboss/redis", "https://github.com/agbossjs/redis", RELEASE, "redis-"],
    // #1520: the 0.1.3 cars
    ["@agboss/mysql", "https://github.com/agbossjs/mysql", RELEASE, "mysql-"],
    ["@agboss/github", "https://github.com/agbossjs/github", RELEASE, "github-"],
    ["@agboss/telegram", "https://github.com/agbossjs/telegram", RELEASE, "telegram-"],
    ["@agboss/slack", "https://github.com/agbossjs/slack", RELEASE, "slack-"],
    // #701: the 0.1.4 car
    ["@agboss/opensearch", "https://github.com/agbossjs/opensearch", RELEASE, "opensearch-"],
  ])(
    "%s is built from %s by %s, from tags with the prefix %j",
    (name, repository, workflow, prefix) => {
      const origin = originOf(name);
      expect(origin).toMatchObject({ repository, workflow });
      expect(origin?.ref.test(`refs/tags/${prefix}v1.2.3`)).toBe(true);
      expect(origin?.ref.test(`refs/tags/${prefix}v1.2.3-rc.1`)).toBe(true);
      expect(origin?.ref.test(`refs/tags/${prefix}v1.2`)).toBe(false);
      expect(origin?.ref.test(`refs/tags/${prefix}v1.2.3.4`)).toBe(false);
      expect(origin?.ref.test(`refs/tags/${prefix}1.2.3`)).toBe(false);
      expect(origin?.ref.test(`refs/heads/${prefix}v1.2.3`)).toBe(false);
      expect(origin?.ref.test(`x/refs/tags/${prefix}v1.2.3`)).toBe(false);
      expect(origin?.ref.test(`refs/tags/${prefix}v1.2.3/x`)).toBe(false);
      expect(origin?.ref.test(`refs/tags/other-${prefix}v1.2.3`)).toBe(false);
    },
  );

  it("a package's tags are its own: another package's tag is not its release", () => {
    expect(originOf("@agboss/core")?.ref.test("refs/tags/postgres-v1.0.0")).toBe(false);
    expect(originOf("@agboss/skills")?.ref.test("refs/tags/v1.0.0")).toBe(false);
    expect(originOf("@agboss/postgres")?.ref.test("refs/tags/redis-v1.0.0")).toBe(false);
    expect(originOf("@agboss/telegram")?.ref.test("refs/tags/slack-v1.0.0")).toBe(false);
    expect(originOf("@agboss/github")?.ref.test("refs/tags/mysql-v1.0.0")).toBe(false);
    expect(originOf("@agboss/opensearch")?.ref.test("refs/tags/v0.1.4")).toBe(false);
    expect(originOf("@agboss/opensearch")?.ref.test("refs/tags/postgres-v0.1.4")).toBe(false);
    expect(originOf("@agboss/postgres")?.ref.test("refs/tags/opensearch-v0.1.4")).toBe(false);
  });

  it("is the same on every look, and a change of what a look gave changes nothing", () => {
    const first = originOf("@agboss/core");
    expect(originOf("@agboss/core")).not.toBe(first);
    expect(originOf("@agboss/core")).toEqual(first);
  });

  it("an own property only: a name of the prototype has no origin", () => {
    for (const name of ["constructor", "toString", "__proto__", "@agboss/unknown", ""])
      expect(originOf(name)).toBeUndefined();
  });
});
