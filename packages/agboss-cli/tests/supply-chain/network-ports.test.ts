/**
 * #1485 — the TUF cache is the user's, never the project's: the project is what is being checked, and a trust anchor
 * a change under review can write is no anchor.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tufCacheOf } from "../../src/supply-chain/network-ports.js";

const temp = (): string => "/tmp/agboss-tuf-fresh";

describe("where the TUF cache lives", () => {
  it("in the user's cache folder: XDG_CACHE_HOME, else ~/.cache", () => {
    expect(tufCacheOf("/work/app", { XDG_CACHE_HOME: "/cache" }, "/home/u", temp)).toBe(
      join("/cache", "agboss", "tuf"),
    );
    expect(tufCacheOf("/work/app", {}, "/home/u", temp)).toBe(
      join("/home/u", ".cache", "agboss", "tuf"),
    );
  });

  it("never inside the project: a home or a cache folder the project holds gives a fresh temporary folder", () => {
    expect(tufCacheOf("/work/app", {}, "/work/app", temp)).toBe(temp());
    expect(tufCacheOf("/work/app", { XDG_CACHE_HOME: "/work/app/.cache" }, "/home/u", temp)).toBe(
      temp(),
    );
    expect(tufCacheOf("/work/app", { XDG_CACHE_HOME: "/work/app" }, "/home/u", temp)).toBe(temp());
  });

  it("a folder that only begins with the project's name is not inside it", () => {
    expect(tufCacheOf("/work/app", { XDG_CACHE_HOME: "/work/app-cache" }, "/home/u", temp)).toBe(
      join("/work/app-cache", "agboss", "tuf"),
    );
  });

  it("a relative cache home is no cache home", () => {
    expect(tufCacheOf("/work/app", { XDG_CACHE_HOME: "cache" }, "relative-home", temp)).toBe(
      temp(),
    );
  });
});
