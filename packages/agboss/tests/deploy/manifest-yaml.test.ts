import { describe, expect, it } from "vitest";
import { readManifests } from "../../src/deploy/manifest-read.js";
import { at } from "../../src/deploy/deploy-read.js";
import { jsonOf, yamlOf } from "../../src/deploy/yaml-emit.js";

describe("#1617: the YAML of the manifests", () => {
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

  it("reads what manifests are written with: block scalars, anchors and merges, flow over lines, markers, a BOM", () => {
    const text = [
      "\uFEFF%YAML 1.2",
      "--- # the first",
      "script: |",
      "  echo hi",
      "  sleep 5",
      "folded: >-",
      "  one",
      "  two",
      "base: &base { a: 1 }",
      "own: { <<: *base, b: 2 }",
      "args: [",
      "  --role,",
      "  worker,",
      "]",
      "plain: a text",
      "  over two lines",
      '"a:b": quoted key',
      "bare : spaced key",
      "quotes: ['it''s', 'a\\n', b]",
      "nested:",
      "  - - x",
      "    - y",
      "...",
      "---",
      "kind: Second",
    ].join("\n");

    expect(readManifests(text)).toEqual({
      documents: [
        {
          script: "echo hi\nsleep 5\n",
          folded: "one two",
          base: { a: 1 },
          own: { a: 1, b: 2 },
          args: ["--role", "worker"],
          plain: "a text over two lines",
          "a:b": "quoted key",
          bare: "spaced key",
          quotes: ["it's", "a\\n", "b"],
          nested: [["x", "y"]],
        },
        { kind: "Second" },
      ],
    });
  });

  it("gives each value the type YAML 1.2 gives it: a quoted number is a text, yes and on are texts", () => {
    expect(readManifests('a: "5"\nb: 5\nc: yes\nd: "true"\ne: true\n').documents).toEqual([
      { a: "5", b: 5, c: "yes", d: "true", e: true },
    ]);
  });

  it("no document and empty ones are none", () => {
    for (const text of ["", "\n", "# only a comment\n", "---\n---\n"])
      expect(readManifests(text)).toEqual({ documents: [] });
  });

  it("a __proto__ key is a key of its map, not its prototype", () => {
    const [document] = readManifests("spec:\n  __proto__:\n    replicas: 9\n").documents;

    expect(at(document, "spec", "replicas")).toBeUndefined();
    expect(at(document, "spec", "__proto__", "replicas")).toBe(9);
    expect(at(document, "constructor")).toBeUndefined();
  });

  it.each([
    ["a line that is no key", "a: 1\nnonsense\n"],
    ["broken JSON", "{ nope"],
    ["a flow list closed by a brace", "ports: [a}\n"],
    ["a flow map closed by a bracket", "labels: {a: b]\n"],
    ["a flow list that is not closed", "ports: [a\n"],
    ["a flow map that is not closed", "labels: {a: b\n"],
    ["text after a flow list", "ports: [a] b\n"],
    ["a quote that is not closed", "name: 'abc\n"],
    ["a key given twice", "replicas: 1\nreplicas: 5\n"],
    ["a key given twice in JSON", '{"replicas": 1, "replicas": 5}'],
    ["a tab for an indent", "a:\n\tb: 1\n"],
    ["an alias of nothing", "a: *gone\n"],
    ["a tag nobody resolves, a warning of the parser", "a: !custom 1\n"],
    ["a second document that is broken", "kind: Deployment\n---\na: [\n"],
    ["another version of YAML", "%YAML 1.1\n---\nreplicas: 010\n"],
  ])("says so when it meets %s, and reads no document", (_name, text) => {
    const read = readManifests(text);
    expect(read.documents).toEqual([]);
    expect(read.problem).toMatch(/^\S[^\n]+$/);
  });

  it("an alias expanded beyond the parser's limit is refused, not expanded", () => {
    const levels = Array.from(
      { length: 8 },
      (_, level) =>
        `l${String(level + 1)}: &l${String(level + 1)} [${Array(10)
          .fill(`*l${String(level)}`)
          .join(", ")}]`,
    );

    const read = readManifests(["l0: &l0 [x]", ...levels].join("\n"));

    expect(read.documents).toEqual([]);
    expect(read.problem).toContain("alias");
  });

  it("text nested beyond the stack is a problem, not a crash", () => {
    const read = readManifests("[".repeat(100_000));

    expect(read.documents).toEqual([]);
    expect(read.problem).toBeTypeOf("string");
  });
});

describe("#1617: the size of a manifest", () => {
  it("a map of 100,000 keys is read, a key given twice at its end found", () => {
    const keys = Array.from({ length: 100_000 }, (_, i) => `k${String(i)}: 1`).join("\n");
    expect(Object.keys(readManifests(keys).documents[0] ?? {})).toHaveLength(100_000);
    expect(readManifests(`${keys}\nk7: 2\n`).problem).toContain("k7 is given twice");
  }, 30_000);

  it("a text over 4 MiB is refused before it is parsed", () => {
    const mebibytes = (size: number) => `# ${"x".repeat(size * 1024 * 1024 - 2)}`;
    expect(readManifests(mebibytes(4))).toEqual({ documents: [] });
    expect(readManifests(`${mebibytes(4)}x`).problem).toContain("longer than 4 MiB");
  });

  it("a key twice in an inner map, or as a number and its text, is found; several merges are not one key", () => {
    expect(readManifests("a: { b: 1, c: { d: 1, d: 2 } }").problem).toContain("d is given twice");
    expect(readManifests('1: a\n"1": b').problem).toContain("1 is given twice");
    const merged = "x: &x { a: 1 }\ny: &y { b: 2 }\nz:\n  <<: *x\n  <<: *y\n";
    expect(readManifests(merged).documents[0]).toMatchObject({ z: { a: 1, b: 2 } });
  });
});
