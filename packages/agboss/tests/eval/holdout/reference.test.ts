import { describe, expect, it } from "vitest";
import {
  canRunHoldout,
  holdoutReferenceOf,
  parseHoldoutReference,
  readBundle,
} from "../../../src/eval/holdout/index.js";
import { bundleOf, caseOf } from "./support.js";

const HEX = "ab".repeat(32);

describe("#1468: the digest-pinned holdoutReference", () => {
  it("names the built-in store's set by the SHA-256 of its content", () => {
    expect(parseHoldoutReference(`holdout:sha256:${HEX}`)).toEqual({
      scheme: "holdout",
      digest: HEX,
    });
    expect(holdoutReferenceOf(HEX)).toBe(`holdout:sha256:${HEX}`);
  });

  it("names an adapter's object by scheme, address and digest", () => {
    expect(parseHoldoutReference(`s3://bucket/key@sha256:${HEX}`)).toEqual({
      scheme: "s3",
      uri: "bucket/key",
      digest: HEX,
    });
    // an address may hold an `@`: the digest is the last one
    expect(parseHoldoutReference(`oci://user@registry.example/repo@sha256:${HEX}`)).toEqual({
      scheme: "oci",
      uri: "user@registry.example/repo",
      digest: HEX,
    });
  });

  it.each([
    ["a mutable name", "holdout:latest"],
    ["a path", "/srv/holdout/desk"],
    ["a short digest", "holdout:sha256:abcd"],
    ["an upper-case digest", `holdout:sha256:${HEX.toUpperCase()}`],
    ["a digest too long", `holdout:sha256:${HEX}0`],
    ["another algorithm", `holdout:sha1:${HEX}`],
    ["an adapter's name with no digest", "s3://bucket/key"],
    ["an adapter's name with a version tag", "s3://bucket/key@v3"],
    ["the built-in scheme written as an adapter's", `holdout://x@sha256:${HEX}`],
    ["a space", `s3://bucket/a b@sha256:${HEX}`],
    ["a line break", `s3://bucket/a\nb@sha256:${HEX}`],
    ["a control character", `s3://bucket/a\u0000b@sha256:${HEX}`],
    ["a text after the digest", `holdout:sha256:${HEX} `],
    ["nothing", ""],
  ])("refuses %s", (_what, text) => {
    expect(parseHoldoutReference(text)).toBeUndefined();
  });

  it("bounds the length it reads", () => {
    const fits = `s3://${"a".repeat(1971)}@sha256:${HEX}`;
    expect(fits).toHaveLength(2048);
    expect(parseHoldoutReference(fits)?.scheme).toBe("s3");
    expect(parseHoldoutReference(`s3://${"a".repeat(1972)}@sha256:${HEX}`)).toBeUndefined();
  });
});

describe("#1468: where the holdout may run (canRunHoldout)", () => {
  const protectedPush = { CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "true" };

  it("allows a release or schedule gate of a trusted CI on a protected ref", () => {
    expect(canRunHoldout("release", protectedPush)).toBe(true);
    expect(canRunHoldout("schedule", protectedPush)).toBe(true);
  });

  it.each(["pull-request", "protected", "", "Release", "release "])(
    "refuses the trigger %j",
    (trigger) => {
      expect(canRunHoldout(trigger, protectedPush)).toBe(false);
    },
  );

  it.each([
    ["a laptop", {}],
    ["CI unset", { GITHUB_REF_PROTECTED: "true" }],
    ["CI empty", { CI: "", GITHUB_REF_PROTECTED: "true" }],
    ["CI false", { CI: "false", GITHUB_REF_PROTECTED: "true" }],
    ["CI 0", { CI: "0", GITHUB_REF_PROTECTED: "true" }],
    ["an unprotected ref", { CI: "true" }],
    ["a protected flag that is not true", { CI: "true", GITHUB_REF_PROTECTED: "false" }],
    ["a pull request", { ...protectedPush, GITHUB_EVENT_NAME: "pull_request" }],
    ["a pull_request_target", { ...protectedPush, GITHUB_EVENT_NAME: "pull_request_target" }],
    ["a head ref (a pull request's)", { ...protectedPush, GITHUB_HEAD_REF: "feature" }],
    [
      "a GitLab merge request event",
      { CI: "true", CI_COMMIT_REF_PROTECTED: "true", CI_PIPELINE_SOURCE: "merge_request_event" },
    ],
    [
      "a GitLab merge request",
      { CI: "true", CI_COMMIT_REF_PROTECTED: "true", CI_MERGE_REQUEST_IID: "7" },
    ],
  ])("refuses %s", (_what, env) => {
    expect(canRunHoldout("release", env)).toBe(false);
  });

  it("accepts a tag and GitLab's protected ref", () => {
    expect(canRunHoldout("release", { CI: "true", GITHUB_REF_TYPE: "tag" })).toBe(true);
    expect(canRunHoldout("schedule", { CI: "1", CI_COMMIT_REF_PROTECTED: "true" })).toBe(true);
  });

  it("is not moved by an empty or false head ref", () => {
    expect(canRunHoldout("release", { ...protectedPush, GITHUB_HEAD_REF: "" })).toBe(true);
    expect(canRunHoldout("release", { ...protectedPush, GITHUB_HEAD_REF: "false" })).toBe(true);
    expect(canRunHoldout("release", { ...protectedPush, CI_MERGE_REQUEST_IID: "0" })).toBe(true);
  });
});

describe("#1468: a set of hidden cases is pure data and one digest", () => {
  const a = caseOf("a", { expected: { finish: "x" } });
  const b = caseOf("b");

  it("is the same set in any order and in JSONL or YAML", () => {
    const one = bundleOf(a, b);
    expect(bundleOf(b, a).digest).toBe(one.digest);
    const jsonl = readBundle("cases.jsonl", `${JSON.stringify(b)}\n\n${JSON.stringify(a)}\n`);
    const yaml = readBundle(
      "cases.yaml",
      "- name: b\n  input: question of b\n- name: a\n  input: question of a\n  expected:\n    finish: x\n",
    );
    for (const read of [jsonl, yaml]) {
      expect(read).toHaveProperty("bundle.digest", one.digest);
      expect(read).toHaveProperty("bundle.text", one.text);
    }
  });

  it("is another set when a case changes", () => {
    expect(bundleOf(caseOf("a", { input: "other" }), b).digest).not.toBe(bundleOf(a, b).digest);
  });

  it("names a case by the head of its surface hash, never by its name", () => {
    const first = bundleOf(a).cases[0];
    expect(first?.id).toBe(`h-${first?.surfaceHash.slice(0, 24) ?? ""}`);
    expect(first?.id).toMatch(/^h-[0-9a-f]{24}$/u);
  });

  it.each([
    ["nothing", "empty", "cases.jsonl", ""],
    ["a record that is no object", "not-a-record", "cases.jsonl", "[1]\n"],
    ["a scalar record", "not-a-record", "cases.jsonl", "3\n"],
    ["a record with no name", "no-name", "cases.jsonl", '{"input":"x"}\n'],
    ["a record with an empty name", "no-name", "cases.jsonl", '{"name":"","input":"x"}\n'],
    ["a record with a name that is no text", "no-name", "cases.jsonl", '{"name":3}\n'],
    ["two records of one name", "duplicate-name", "cases.jsonl", '{"name":"a"}\n{"name":"a"}\n'],
    ["JSON that is no JSON", "unreadable", "cases.jsonl", "{not json\n"],
    ["a YAML alias", "unreadable", "cases.yaml", "- name: a\n  x: &n 1\n  y: *n\n"],
    ["a file of another format", "unreadable", "cases.txt", '{"name":"a"}\n'],
  ])("refuses %s", (_what, problem, path, text) => {
    expect(readBundle(path, text)).toEqual({ problem });
  });
});
