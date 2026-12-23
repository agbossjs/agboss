import { describe, expect, it } from "vitest";
import { readManifests } from "../../src/deploy/yaml-read.js";
import { jsonOf, yamlOf } from "../../src/deploy/yaml-emit.js";

describe("#1617: the YAML subset of the manifests", () => {
  it("writes what it reads back, strings that could be another type quoted", () => {
    const value = {
      apiVersion: "apps/v1",
      port: 8080,
      on: true,
      none: null,
      text: "8080",
      word: "true",
      spaced: "a b: c",
      empty: "",
      list: [],
      map: {},
      args: ["--role", "worker"],
      ports: [{ containerPort: 8080, name: "http" }],
      nested: { a: { b: "c" } },
    };
    const text = yamlOf(value);
    expect(text).toContain('text: "8080"');
    expect(text).toContain('word: "true"');
    expect(text).toContain("list: []");
    expect(text).toContain("map: {}");
    expect(text.endsWith("\n")).toBe(true);
    expect(readManifests(text).documents).toEqual([{ ...value, empty: "" }]);
  });

  it("writes a list of maps with the first key on the dash", () => {
    expect(yamlOf({ a: [{ x: 1, w: [{ z: 2 }] }, "s"] })).toBe(
      "a:\n  - x: 1\n    w:\n      - z: 2\n  - s\n",
    );
  });

  it("skips what is undefined and a map with nothing left is written empty", () => {
    expect(yamlOf({ a: undefined, b: 1, c: { d: undefined } })).toBe("b: 1\nc: {}\n");
  });

  it("reads comments, flow collections, quotes, a list at the key's indent and several documents", () => {
    const text = [
      "# a manifest",
      "kind: Deployment # trailing",
      "metadata:",
      "  name: 'it''s'",
      '  note: "a # not a comment"',
      "  labels: {a: b, c: 'd'}",
      "spec:",
      "  items:",
      "  - one",
      "  - name: two",
      "    ports: [80, 443]",
      "  - ",
      "    deep: yes",
      "---",
      "kind: Other",
      "---",
      "",
    ].join("\n");
    expect(readManifests(text)).toEqual({
      documents: [
        {
          kind: "Deployment",
          metadata: { name: "it's", note: "a # not a comment", labels: { a: "b", c: "d" } },
          spec: { items: ["one", { name: "two", ports: [80, 443] }, { deep: "yes" }] },
        },
        { kind: "Other" },
      ],
    });
  });

  it("reads nested flow collections, an empty value and an empty one", () => {
    expect(
      readManifests("a: [[1, x], {b: [y]}, 'q, r']\nc: {d: , e: \"f\", g: {}}\nh: []\n").documents,
    ).toEqual([{ a: [[1, "x"], { b: ["y"] }, "q, r"], c: { d: null, e: "f", g: {} }, h: [] }]);
  });

  it("reads JSON, an object or a list of objects", () => {
    expect(readManifests(jsonOf({ family: "x", n: [1] })).documents).toEqual([
      { family: "x", n: [1] },
    ]);
    expect(readManifests('[{"a":1},{"b":2}]').documents).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reads null where a key has nothing under it and CRLF lines", () => {
    expect(readManifests("a:\r\nb: 1\r\n").documents).toEqual([{ a: null, b: 1 }]);
  });

  it.each([
    ["a block scalar", "run: |\n  echo hi\n"],
    ["an anchor", "base: &x\n  a: 1\n"],
    ["a line that is no key", "a: 1\nnonsense\n"],
    ["broken JSON", "{ nope"],
    ["a flow list closed by a brace", "ports: [a}\n"],
    ["a flow map closed by a bracket", "labels: {a: b]\n"],
    ["a flow map with no key", "labels: {a}\n"],
    ["a flow list that is not closed", "ports: [a\n"],
    ["a flow map that is not closed", "labels: {a: b\n"],
    ["text after a flow list", "ports: [a] b\n"],
  ])("says so when it meets %s, and reads no document", (_name, text) => {
    const read = readManifests(text);
    expect(read.documents).toEqual([]);
    expect(read.problem).toBeTypeOf("string");
  });
});
