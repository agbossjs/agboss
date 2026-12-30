/** #1625 AC4 — what a generated client remembers of its document, the options `--sync` keeps on a tool, and the security a document says. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { namesOf } from "../../src/scaffold/names.js";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { keptToolOptions, withToolOptions } from "../../src/openapi-sync/keep.js";
import {
  diffOf,
  operationDigest,
  provenanceFor,
  provenanceLine,
  provenanceOf,
  specDigest,
  TOOL_NAME,
  type Provenance,
} from "../../src/openapi-sync/provenance.js";
import { operationSecurity, schemesOf } from "../../src/scaffold/openapi-security.js";
import type { OperationModel } from "../../src/scaffold/openapi-spec.js";

const prov = (operations: [string, string][]): Provenance => ({
  version: 1,
  source: "pets.yaml",
  specSha256: "a".repeat(64),
  operations: operations.map(([name, sha256]) => ({ name, sha256 })),
});
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A minimal operation of the model, named `kebab`. */
function operationOf(kebab: string): OperationModel {
  return {
    names: namesOf(kebab),
    method: "get",
    path: "/x",
    summary: "s",
    classes: [],
    input: undefined,
    params: [],
    body: undefined,
    output: { kind: "text" },
    idempotencyHeader: undefined,
    security: undefined,
  };
}

describe("AC4: provenance", () => {
  it("AC4: the line round-trips; a text without it has none; it has to start its line", () => {
    const line = provenanceLine(prov([["get-pet-tool", "1"]]));

    expect(line.startsWith("// @agboss-openapi {")).toBe(true);
    expect(provenanceOf(`${line}\nimport x;\n`)).toEqual(prov([["get-pet-tool", "1"]]));
    expect(provenanceOf(`import a;\n${line}   \nimport x;\n`)).toEqual(
      prov([["get-pet-tool", "1"]]),
    );
    expect(provenanceOf("nothing\n")).toBeUndefined();
    expect(provenanceOf(` ${line}\n`)).toBeUndefined();
    expect(provenanceOf(`x ${line}\n`)).toBeUndefined();
    expect(provenanceOf(`${line} trailing\n`)).toBeUndefined();
  });

  it.each([
    "{not json}",
    '{"version":2,"operations":[]}',
    '{"version":1}',
    '{"version":1,"operations":"x"}',
    "{}",
  ])(
    "AC4: a line that does not read as a version 1 provenance (%s) is a typed error, never a guess",
    (json) => {
      expect(() => provenanceOf(`// @agboss-openapi ${json}\n`)).toThrowError(ScaffoldUsageError);
      expect(() => provenanceOf(`// @agboss-openapi ${json}\n`)).toThrowError(
        /does not read as a version 1 provenance: nothing is synced/,
      );
    },
  );

  it("AC4: the digests are the sha-256 of the JSON", () => {
    expect(specDigest({ a: 1 })).toBe(sha('{"a":1}'));
    const op = operationOf("get-pet");

    expect(operationDigest(op)).toBe(sha(JSON.stringify(op)));
  });

  it("AC4: added, updated and removed operations are told apart by name and digest", () => {
    const before = prov([
      ["a-tool", "1"],
      ["b-tool", "1"],
      ["c-tool", "1"],
    ]);
    const now = prov([
      ["a-tool", "1"],
      ["b-tool", "2"],
      ["d-tool", "1"],
    ]);

    expect(diffOf(before, now)).toEqual({
      added: ["d-tool"],
      updated: ["b-tool"],
      removed: ["c-tool"],
    });
    expect(diffOf(before, before)).toEqual({ added: [], updated: [], removed: [] });
  });

  it("AC4: what a generation records: the source, the document, each tool's digest, and the options that were not the defaults", () => {
    const op = operationOf("get-pet");
    const plain = provenanceFor("p.yaml", { a: 1 }, [op], undefined);
    const full = provenanceFor("p.yaml", { a: 1 }, [op], "getPet", {
      timeout: "5000",
      auth: "bearer",
    });

    const written = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
    expect(written(plain)).toStrictEqual({
      version: 1,
      source: "p.yaml",
      specSha256: sha('{"a":1}'),
      operations: [{ name: "get-pet-tool", sha256: operationDigest(op) }],
    });
    expect(written(full)).toStrictEqual({
      ...(written(plain) as object),
      only: "getPet",
      timeout: "5000",
      auth: "bearer",
    });
    expect(written(provenanceFor("p", {}, [], undefined, { auth: "auto" }))).not.toHaveProperty(
      "auth",
    );
    expect(
      written(provenanceFor("p", {}, [], undefined, { timeout: undefined, auth: undefined })),
    ).not.toHaveProperty("timeout");
    expect(provenanceFor("p", {}, [], "a,b").only).toBe("a,b");
    expect(provenanceFor("p", {}, [], undefined, { auth: "none" }).auth).toBe("none");
  });
});

describe("AC4: the names of a provenance line are tool names", () => {
  const line = (name: unknown): string =>
    `// @agboss-openapi ${JSON.stringify({ version: 1, source: "p.yaml", specSha256: "a", operations: [{ name, sha256: "1" }] })}\n`;

  it.each([
    "../../x-tool",
    "a/b-tool",
    "get-pet",
    "Get-tool",
    "x tool",
    "-tool",
    "a--b-tool",
    "..-tool",
    "a-tool\n",
    "a-tool-",
  ])("AC4: %j names no tool: a typed error, nothing is synced", (name) => {
    expect(TOOL_NAME.test(name)).toBe(false);
    expect(() => provenanceOf(line(name))).toThrowError(ScaffoldUsageError);
    expect(() => provenanceOf(line(name))).toThrowError(/no tool name/);
  });

  it.each([
    [["get-pet-tool"], '["get-pet-tool"]'],
    [{ name: "get-pet-tool" }, '{"name":"get-pet-tool"}'],
  ])(
    "AC4: a name that only reads as a tool name once made text (%j) is no tool name: refused",
    (name, shown) => {
      expect(() => provenanceOf(line(name))).toThrowError(
        `the @agboss-openapi line names an operation ${shown}, which is no tool name`,
      );
    },
  );

  it("AC4: a name that is no text is refused too; get-pet-tool and a-1-tool are tool names", () => {
    expect(() => provenanceOf(line(5))).toThrowError(/names an operation 5, which is no tool name/);
    expect(provenanceOf(line("get-pet-tool"))?.operations[0]?.name).toBe("get-pet-tool");
    expect(provenanceOf(line("a-1-tool"))?.operations[0]?.name).toBe("a-1-tool");
    expect(provenanceOf(line("x-tool"))?.operations[0]?.name).toBe("x-tool");
  });
});

describe("AC4: an operation's own security", () => {
  it("AC4: nothing said is the document's; [] is public; another scheme is its own; the same as the document's is nothing", () => {
    const shared = [{ bearer: [] }];

    expect(operationSecurity(undefined, shared)).toBeUndefined();
    expect(operationSecurity([], shared)).toEqual([]);
    expect(operationSecurity([{}], shared)).toEqual([]);
    expect(operationSecurity([{ oauth: [] }], shared)).toEqual(["oauth"]);
    expect(operationSecurity([{ bearer: [] }], shared)).toBeUndefined();
    expect(operationSecurity([{ b: [], a: [] }], shared)).toEqual(["a", "b"]);
    expect(operationSecurity([{}, { x: [] }], shared)).toEqual(["x"]);
    expect(operationSecurity([{ x: [] }], undefined)).toEqual(["x"]);
    expect(operationSecurity([], undefined)).toBeUndefined();
    expect(schemesOf([{}, { b: [], a: [] }, { c: [] }])).toEqual(["a", "b"]);
    expect(schemesOf(undefined)).toEqual([]);
  });
});

const FILE = "src/tools/x.tool.ts";
const written = (extra: string, imports = ""): string =>
  `import { Tool } from "@agboss/core";\n${imports}\n@Tool({\n  name: "x-tool",\n  timeout: seconds(30),\n${extra}})\nexport class XTool {}\n`;

describe("AC4: the options a person put on a tool", () => {
  it("AC4: approval, maxResultSize, preferInstead and parameterPrompts are kept as written; name, description and the rest are not", () => {
    const old = written(
      '  approval: ManagerApproval,\n  maxResultSize: kilobytes(4),\n  preferInstead: [{ tool: "y-tool", when: "w" }],\n  parameterPrompts: { id: "the id" },\n  description: "mine",\n  effect: "read-only",\n',
      'import { ManagerApproval } from "../approvals.js";\nimport { kilobytes } from "@agboss/core/units";',
    );

    const kept = keptToolOptions(FILE, old);

    expect(kept.map((one) => one.key)).toEqual([
      "approval",
      "maxResultSize",
      "preferInstead",
      "parameterPrompts",
    ]);
    expect(kept.map((one) => one.property)).toEqual([
      "approval: ManagerApproval",
      "maxResultSize: kilobytes(4)",
      'preferInstead: [{ tool: "y-tool", when: "w" }]',
      'parameterPrompts: { id: "the id" }',
    ]);
    expect(kept[0]?.imports).toEqual([{ module: "../approvals.js", name: "ManagerApproval" }]);
    expect(kept[1]?.imports).toEqual([{ module: "@agboss/core/units", name: "kilobytes" }]);
    expect(kept[2]?.imports).toEqual([]);
  });

  it("AC4: a shorthand property is kept; an @Agent or a @Tool with no options object is no tool options; only the names a property uses are imported", () => {
    const shorthand = written("  approval,\n", 'import { approval, other } from "../a.js";');
    const agent =
      'import { Agent } from "@agboss/core";\n@Agent({ maxResultSize: 1 })\nexport class A {}\n';
    const noObject = 'import { Tool } from "@agboss/core";\n@Tool("x")\nexport class A {}\n';
    const both = `${agent}${written("  maxResultSize: 2,\n")}`;
    const outsideImport = written(
      "  maxResultSize: 3,\n",
      'import D from "d";\nimport * as ns from "ns";\nimport "side";\nimport { unused } from "u";',
    );

    expect(keptToolOptions(FILE, shorthand)).toEqual([
      { key: "approval", property: "approval", imports: [{ module: "../a.js", name: "approval" }] },
    ]);
    expect(keptToolOptions(FILE, agent)).toEqual([]);
    expect(keptToolOptions(FILE, noObject)).toEqual([]);
    expect(keptToolOptions(FILE, both).map((one) => one.property)).toEqual(["maxResultSize: 2"]);
    expect(keptToolOptions(FILE, outsideImport)[0]?.imports).toEqual([]);
    expect(keptToolOptions(FILE, "export const x = 1;\n")).toEqual([]);
    expect(
      keptToolOptions(
        FILE,
        'import { Tool } from "@agboss/core";\n@Tool({ ...rest, [k]: 1, approval: A })\nexport class A {}\n',
      ).map((one) => one.key),
    ).toEqual(["approval"]);
  });

  it("#1609: a hand-set timeout, toolInterceptors and excludeToolInterceptors replace what is generated", () => {
    const old = written(
      "  toolInterceptors: [Audit],\n  excludeToolInterceptors: [Log],\n",
      'import { minutes } from "@agboss/core/units";\nimport { Audit, Log } from "../audit.js";',
    ).replace("timeout: seconds(30)", "timeout: minutes(2)");
    const generated = written("", 'import { seconds } from "@agboss/core/units";');

    const next = withToolOptions(FILE, generated, keptToolOptions(FILE, old));

    expect(next).toContain("timeout: minutes(2),");
    expect(next).not.toContain("seconds");
    expect(next).toContain("toolInterceptors: [Audit],");
    expect(next).toContain("excludeToolInterceptors: [Log],");
    expect(next).toContain('import { minutes } from "@agboss/core/units";');
    expect(next).toContain('import { Audit, Log } from "../audit.js";');
    // a tool that still uses `seconds` elsewhere keeps its import
    const used = withToolOptions(
      FILE,
      `${generated}export const wait = seconds(1);\n`,
      keptToolOptions(FILE, old),
    );
    expect(used).toContain("seconds, minutes");
  });

  it("AC4: the kept properties go to the end of the generated options with their imports; one the generated tool has is not doubled", () => {
    const old = written(
      "  approval: ManagerApproval,\n  maxResultSize: kilobytes(4),\n",
      'import { ManagerApproval } from "../approvals.js";\nimport { kilobytes } from "@agboss/core/units";',
    );
    const kept = keptToolOptions(FILE, old);

    const next = withToolOptions(
      FILE,
      written("", 'import { seconds } from "@agboss/core/units";'),
      kept,
    );

    expect(next).toBe(
      'import { ManagerApproval } from "../approvals.js";\nimport { Tool } from "@agboss/core";\nimport { seconds, kilobytes } from "@agboss/core/units";\n@Tool({\n  name: "x-tool",\n  timeout: seconds(30),\n  approval: ManagerApproval,\n  maxResultSize: kilobytes(4),\n})\nexport class XTool {}\n',
    );
    const again = withToolOptions(FILE, next, kept);
    expect(again).toBe(next);
  });

  it("AC4: two names from one module join its import; a name already imported is not imported again; a module with no named import gets a line", () => {
    const kept = [
      {
        key: "a",
        property: "a: one(two)",
        imports: [
          { module: "m", name: "one" },
          { module: "m", name: "two" },
          { module: "m", name: "one" },
        ],
      },
      { key: "b", property: "b: three", imports: [{ module: "n", name: "three" }] },
    ];
    const generated = written(
      "",
      'import { zero } from "m";\nimport * as star from "n";\nimport { have } from "o";',
    );

    const next = withToolOptions(FILE, generated, kept);

    expect(next).toContain('import { zero, one, two } from "m";');
    expect(next).toContain('import { three } from "n";\n');
    expect(withToolOptions(FILE, written("", 'import { one } from "m";'), kept)).toContain(
      'import { one, two } from "m";',
    );
    expect(
      withToolOptions(FILE, written("", 'import { one, two } from "m";'), [...kept.slice(0, 1)]),
    ).not.toContain('"m";\nimport');
  });

  it("AC4: a new import line lists every name of its module; a side-effect import of the module is no import to join; a name with a dollar sign is found as itself", () => {
    const two = {
      key: "a",
      property: "a: one(two)",
      imports: [
        { module: "m", name: "one" },
        { module: "m", name: "two" },
      ],
    };
    const dollar = keptToolOptions(
      FILE,
      written(
        "  approval: $guard(),\n  maxResultSize: guard(),\n",
        'import { $guard, guard } from "../g.js";',
      ),
    );

    expect(withToolOptions(FILE, written(""), [two])).toContain('import { one, two } from "m";\n');
    const sideEffect = withToolOptions(FILE, written("", 'import "m";'), [two]);
    expect(sideEffect).toContain('import { one, two } from "m";\n');
    expect(sideEffect).toContain('import "m";\n');
    expect(dollar.map((one) => one.imports.map((name) => name.name))).toEqual([
      ["$guard"],
      ["guard"],
    ]);
  });

  it("#1609: an option that replaces a generated one brings its import; one written the same changes nothing", () => {
    const timeout = {
      key: "timeout",
      property: "timeout: minutes(2)",
      imports: [{ module: "m", name: "minutes" }],
    };

    const next = withToolOptions(FILE, written(""), [timeout]);
    expect(next).toContain("timeout: minutes(2),");
    expect(next).toContain('import { minutes } from "m";');

    const same = written("").replace("timeout: seconds(30)", "timeout: minutes(2)");
    expect(withToolOptions(FILE, same, [timeout])).toBe(same);
  });

  it("AC4: only an import declaration is an import: a re-export of the module before it is not joined, the import is", () => {
    const kept = [{ key: "a", property: "a: one", imports: [{ module: "m", name: "one" }] }];
    const generated = written("", 'export { z } from "m";\nimport { zero } from "m";');

    const next = withToolOptions(FILE, generated, kept);

    expect(next).toContain('export { z } from "m";\nimport { zero, one } from "m";');
    expect(next).not.toContain('import { one } from "m";');
  });

  it("AC4: an import whose module is no string (a parse error) names no module: nothing of it is carried", () => {
    const kept = keptToolOptions(
      FILE,
      written(
        "  approval: Broken,\n  maxResultSize: fine(),\n",
        'import { Broken } from broken;\nimport { fine } from "f";',
      ),
    );

    expect(kept.map((one) => one.imports)).toEqual([[], [{ module: "f", name: "fine" }]]);
  });

  it("AC4: an @Tool whose argument is no object literal (a variable, a call, nothing) has no options to keep or to put back", () => {
    const keep = [{ key: "a", property: "a: 1", imports: [] }];

    for (const argument of ["options", "make()", ""]) {
      const text = `import { Tool } from "@agboss/core";\n@Tool(${argument})\nexport class XTool {}\n`;

      expect(keptToolOptions(FILE, text)).toEqual([]);
      expect(withToolOptions(FILE, text, keep)).toBe(text);
    }
  });

  it("AC4: nothing kept, or no @Tool, leaves the file as it is", () => {
    expect(withToolOptions(FILE, written(""), [])).toBe(written(""));
    expect(
      withToolOptions(FILE, "export const x = 1;\n", [{ key: "a", property: "a: 1", imports: [] }]),
    ).toBe("export const x = 1;\n");
  });
});
