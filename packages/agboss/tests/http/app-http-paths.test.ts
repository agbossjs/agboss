/** #1617 AC1: two mounts that take one path, and a path that is none, are refused before anything listens. */
import { describe, expect, it } from "vitest";
import { checkedMounts, PathKind, type PathMount } from "../../src/http/app-http-paths.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";

const exact = (path: string, label = `exact ${path}`): PathMount => ({
  kind: PathKind.Exact,
  path,
  label,
});
const prefix = (path: string, label = `prefix ${path}`): PathMount => ({
  kind: PathKind.Prefix,
  path,
  label,
});

describe("#1617: the paths of the mounts", () => {
  it("distinct paths pass, a prefix does not take the sibling that only starts with its name", () => {
    expect(() => {
      checkedMounts([
        exact("/livez"),
        exact("/a"),
        exact("/a/b"),
        prefix("/a2a"),
        prefix("/a2a-two"),
        exact("/hooks/slack"),
      ]);
    }).not.toThrow();
    expect(() => {
      checkedMounts([exact("/api"), prefix("/api/v1")]);
    }).not.toThrow();
    expect(() => {
      checkedMounts([prefix("/api/v1"), exact("/api")]);
    }).not.toThrow();
    expect(() => {
      checkedMounts([exact("/api/v1"), exact("/api")]);
    }).not.toThrow();
  });

  it.each([
    ["two exact paths that are one", [exact("/hook", "a"), exact("/hook", "b")]],
    ["two prefixes that are one", [prefix("/mcp", "a"), prefix("/mcp", "b")]],
    ["a prefix inside another", [prefix("/api", "a"), prefix("/api/v1", "b")]],
    ["the other way round", [prefix("/api/v1", "a"), prefix("/api", "b")]],
    ["an exact path under a prefix", [prefix("/api", "a"), exact("/api/x", "b")]],
    ["an exact path that is a prefix", [exact("/api", "a"), prefix("/api", "b")]],
    ["the root prefix and anything", [prefix("/", "a"), exact("/livez", "b")]],
  ])("%s is refused, naming both mounts", (_name, mounts) => {
    let caught: unknown;
    try {
      checkedMounts(mounts);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError.Option);
    for (const mount of mounts)
      expect((caught as Error).message).toContain(`${mount.label} (${mount.path})`);
  });

  it.each(["livez", "/a b", "/a?x=1", "/a#b", "/a/", "", " /a"])(
    "the path %j is no path of a mount",
    (path) => {
      expect(() => {
        checkedMounts([exact(path, "the mount")]);
      }).toThrow(ConfigError.Option);
      expect(() => {
        checkedMounts([exact(path, "the mount")]);
      }).toThrow(/the mount is /u);
    },
  );

  it("the root is a path", () => {
    expect(() => {
      checkedMounts([prefix("/")]);
    }).not.toThrow();
  });
});
