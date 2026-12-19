/** #1625 AC4 — what a generated client remembers of its document, and the tool options `--sync` keeps. */
import { describe, expect, it } from "vitest";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { keptToolOptions, withToolOptions } from "../../src/openapi-sync/keep.js";
import { diffOf, provenanceLine, provenanceOf } from "../../src/openapi-sync/provenance.js";
import { operationSecurity } from "../../src/scaffold/openapi-security.js";

const prov = (operations: [string, string][]) => ({
  version: 1 as const,
  source: "pets.yaml",
  specSha256: "a".repeat(64),
  operations: operations.map(([name, sha256]) => ({ name, sha256 })),
});

describe("AC4: provenance", () => {
  it("AC4: the line round-trips and is the first comment of a file; a file without one has none", () => {
    const line = provenanceLine(prov([["get-pet-tool", "1"]]));

    expect(provenanceOf(`${line}\nimport x;\n`)).toEqual(prov([["get-pet-tool", "1"]]));
    expect(provenanceOf("// @agboss-openapi {not json}\n")).toBeUndefined();
    expect(provenanceOf('// @agboss-openapi {"version":2,"operations":[]}\n')).toBeUndefined();
    expect(provenanceOf("nothing\n")).toBeUndefined();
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
  });
});

describe("AC4: the options a person put on a tool", () => {
  const written = (extra: string): string =>
    `import { Tool } from "@agboss/core";\nimport { ManagerApproval } from "../approvals.js";\n\n@Tool({\n  name: "get-pet-tool",\n  timeout: seconds(30),\n${extra}})\nexport class GetPetTool {}\n`;

  it("AC4: approval, maxResultSize, preferInstead and parameterPrompts are kept, with the import an approval needs; the generated options are not", () => {
    const old = written(
      "  approval: ManagerApproval,\n  maxResultSize: 4096,\n  description: 'mine',\n",
    );

    const kept = keptToolOptions(old);
    const next = withToolOptions(written(""), kept);

    expect(kept.map((one) => one.property)).toEqual([
      "approval: ManagerApproval",
      "maxResultSize: 4096",
    ]);
    expect(next).toContain("  approval: ManagerApproval,\n  maxResultSize: 4096,\n})");
    expect(next).toContain('import { ManagerApproval } from "../approvals.js";');
    expect(kept[0]?.imports).toEqual([{ module: "../approvals.js", name: "ManagerApproval" }]);
    expect(next).not.toContain("mine");
    expect(withToolOptions(next, kept).match(/approval: ManagerApproval/gu)).toHaveLength(1);
  });

  it("AC4: a name a kept option uses from a module the tool already imports joins that import", () => {
    const old = written("  maxResultSize: kilobytes(4),\n").replace(
      'import { Tool } from "@agboss/core";',
      'import { Tool } from "@agboss/core";\nimport { kilobytes, seconds } from "@agboss/core/units";',
    );
    const fresh = written("").replace(
      'import { Tool } from "@agboss/core";',
      'import { Tool } from "@agboss/core";\nimport { seconds } from "@agboss/core/units";',
    );

    const next = withToolOptions(fresh, keptToolOptions(old));

    expect(next).toContain('import { seconds, kilobytes } from "@agboss/core/units";');
    expect(next).toContain("maxResultSize: kilobytes(4),");
  });

  it("AC4: no kept option leaves the generated tool as it is", () => {
    expect(withToolOptions(written(""), [])).toBe(written(""));
    expect(keptToolOptions(written(""))).toEqual([]);
  });
});

describe("AC4: the names of a provenance line are tool names", () => {
  const line = (name: string): string =>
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
  ])("AC4: %j names no tool: a typed error, nothing is synced", (name) => {
    expect(() => provenanceOf(line(name))).toThrowError(ScaffoldUsageError);
    expect(() => provenanceOf(line(name))).toThrowError(/no tool name/);
  });

  it("AC4: get-pet-tool and a-1-tool are tool names", () => {
    expect(provenanceOf(line("get-pet-tool"))?.operations[0]?.name).toBe("get-pet-tool");
    expect(provenanceOf(line("a-1-tool"))?.operations[0]?.name).toBe("a-1-tool");
  });
});
