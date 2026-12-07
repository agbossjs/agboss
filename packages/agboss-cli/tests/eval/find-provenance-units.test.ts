/**
 * #1471, #1453 decision 61: `agboss eval find-provenance` — which files of the project name what an erasure reached: how the ids
 * are given, which files are read, how an id is told from the text around it, what is said, and what is never printed.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { evalFindProvenanceCommand } from "../../src/eval/find-provenance-cli.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { repoOf } from "../cli/gate-pr-repo.js";

const said: string[] = [];
const contextOf = (cwd: string, values: OptionValues): CommandContext =>
  asFixture<CommandContext>({
    command: "eval find-provenance",
    values,
    positionals: [],
    io: { cwd },
    say: (line: string) => said.push(line),
  });

/** A folder that is no repository, with `files` (a path → its text). */
function plainWith(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-find-provenance-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const find = async (root: string, values: OptionValues) => {
  said.length = 0;
  const outcome = await evalFindProvenanceCommand(contextOf(root, values));
  return outcome.result as {
    scanned: number;
    matches: { file: string; line: number; kind: string; id: string }[];
  };
};
const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    return error as CliError;
  }
  throw new Error("expected a refusal");
};

describe("what is looked for", () => {
  const root = plainWith({ "a.md": "x" });

  it("is asked for: ids, threads, a tenant or a manifest; an empty id is none", () => {
    for (const values of [
      {},
      { execution: [""] },
      { execution: [",", ""], thread: [",,"], tenant: [""] },
    ]) {
      const error = refusal(() => void evalFindProvenanceCommand(contextOf(root, values)));

      expect([error.kind, error.code]).toEqual(["usage", "usage.missing-argument"]);
      expect(error.message).toBe(
        "agboss eval find-provenance needs --execution <ids>, --thread <ids>, --tenant <id> or --from-file <manifest.jsonl> — see agboss help eval find-provenance",
      );
    }
  });

  it("is a comma list of ids for an execution and a thread, repeated as often as given; a tenant is one id as it is written", async () => {
    const project = plainWith({
      "a.md": "e1 e2 e3 t1 t2 t3 a,b\n",
      "b.json": '{"tenantId": "a,b"}',
    });

    const found = await find(project, {
      execution: ["e1,e2", "e3"],
      thread: ["t1", "t2,t3"],
      tenant: ["a,b"],
    });

    expect(found.matches.map((one) => `${one.kind} ${one.id}`).sort()).toEqual([
      "execution e1",
      "execution e2",
      "execution e3",
      "tenant a,b",
      "thread t1",
      "thread t2",
      "thread t3",
    ]);
  });

  it("is enough when the ids given, in any kinds, add up to something: an execution and a tenant are two needles, not none", async () => {
    const project = plainWith({ "a.json": '{"tenantId":"t1"}\ne1\n' });

    const found = await find(project, { execution: ["e1"], tenant: ["t1"] });

    expect(found.matches.map((one) => `${one.kind} ${one.id}`)).toEqual([
      "tenant t1",
      "execution e1",
    ]);
  });

  it("is an id found as a text option too: --execution x given once as text", async () => {
    const project = plainWith({ "a.md": "found-it\n" });

    const found = await find(project, { execution: ["found-it"] });

    expect(found.matches).toEqual([{ file: "a.md", line: 1, kind: "execution", id: "found-it" }]);
  });
});

describe("the manifest an erasure wrote", () => {
  const manifest = (lines: string[]) => lines.join("\n");

  it("adds its executions and threads to the ids given, blank lines skipped, resolved from the working directory", async () => {
    const project = plainWith({
      "m.manifest": manifest([
        '{"kind":"execution","tenantId":"acme","id":"e-m"}',
        "",
        "   ",
        '{"kind":"thread","tenantId":"acme","id":"t-m"}',
      ]),
      "a.md": "e-m t-m e-g\n",
    });

    const found = await find(project, { "from-file": "m.manifest", execution: ["e-g"] });

    expect(found.matches.map((one) => `${one.kind} ${one.id}`)).toEqual([
      "execution e-m",
      "thread t-m",
      "execution e-g",
    ]);
  });

  it("is refused where a line is no JSON, naming the file", () => {
    const project = plainWith({ "m.manifest": '{"kind":"execution","id":"e"}\nnot json\n' });

    const error = refusal(
      () => void evalFindProvenanceCommand(contextOf(project, { "from-file": "m.manifest" })),
    );

    expect([error.kind, error.code]).toEqual(["language", "erase.manifest-invalid"]);
    expect(error.message).toBe(
      `${join(project, "m.manifest")} is not a provenance manifest: a line is no JSON`,
    );
  });

  it("is refused where a line has no id, an id that is no text, or a kind that is neither an execution nor a thread", () => {
    for (const line of [
      '{"kind":"execution"}',
      '{"id":"e"}',
      '{"kind":"execution","id":5}',
      '{"kind":"tenant","id":"e"}',
      '{"kind":"Execution","id":"e"}',
      "[]",
      "7",
    ]) {
      const project = plainWith({ "m.manifest": `${line}\n` });

      const error = refusal(
        () => void evalFindProvenanceCommand(contextOf(project, { "from-file": "m.manifest" })),
      );

      expect([error.kind, error.code], line).toEqual(["language", "erase.manifest-invalid"]);
      expect(error.message).toBe(
        `${join(project, "m.manifest")} is not a provenance manifest: a line has no kind and id`,
      );
    }
  });

  it("adds nothing for an empty id, and is no needle on its own", () => {
    const project = plainWith({ "m.manifest": '{"kind":"execution","id":""}\n' });

    expect(
      refusal(
        () => void evalFindProvenanceCommand(contextOf(project, { "from-file": "m.manifest" })),
      ).code,
    ).toBe("usage.missing-argument");
  });
});

describe("the files that are read", () => {
  const ids = { execution: ["needle"] };

  it("are the text of a project: code, data and documents, by extension, wherever in the tree", async () => {
    const named = [
      "a.ts",
      "a.mts",
      "a.cts",
      "a.js",
      "a.mjs",
      "a.cjs",
      "a.tsx",
      "a.jsx",
      "a.json",
      "a.jsonl",
      "a.yaml",
      "a.yml",
      "a.md",
    ];
    const other = ["a.txt", "a.png", "a.tsq", "a.json5", "a.md.bak", "Makefile", "a"];
    const project = plainWith(
      Object.fromEntries([...named, ...other].map((name) => [`deep/er/${name}`, "needle\n"])),
    );

    const found = await find(project, ids);

    expect(found.scanned).toBe(named.length);
    expect(found.matches.map((one) => one.file).sort()).toEqual(
      named.map((name) => `deep/er/${name}`).sort(),
    );
  });

  it("leave out the folders that are not the project's: dependencies, git's own, builds and coverage", async () => {
    const project = plainWith({
      "node_modules/x/a.md": "needle",
      ".git/a.md": "needle",
      "dist/a.md": "needle",
      "coverage/a.md": "needle",
      "src/node_modules/a.md": "needle",
      "src/dist/a.md": "needle",
      "builds/a.md": "needle",
      "kept/a.md": "needle",
      "src/a.md": "needle",
    });

    const found = await find(project, ids);

    expect(found.matches.map((one) => one.file).sort()).toEqual([
      "builds/a.md",
      "kept/a.md",
      "src/a.md",
    ]);
    expect(found.scanned).toBe(3);
  });

  it("are the tracked files only, where the project is a git checkout: what git does not track is not the project's", async () => {
    const top = repoOf({ "tracked/a.md": "needle\n", "ignored/node_modules/b.md": "needle\n" });
    writeFileSync(join(top, "untracked.md"), "needle\n");

    const found = await find(top, ids);

    expect(found.matches.map((one) => one.file).sort()).toEqual([
      "ignored/node_modules/b.md",
      "tracked/a.md",
    ]);
    expect(found.scanned).toBe(2);
  });

  it("leave out a file larger than five million bytes, which is not read at all, and read one of exactly that size", async () => {
    const filler = (size: number, tail: string) => `${"x".repeat(size - tail.length - 1)}\n${tail}`;
    const project = plainWith({
      "big.md": filler(5_000_001, "needle"),
      "edge.md": filler(5_000_000, "needle"),
      "small.md": "needle",
    });

    const found = await find(project, ids);

    expect(found.matches.map((one) => one.file).sort()).toEqual(["edge.md", "small.md"]);
    expect(found.scanned).toBe(2);
  });

  it("leave out a tracked file that is gone from the working tree, and count it for nothing", async () => {
    const top = repoOf({ "kept/a.md": "needle\n", "gone/b.md": "needle\n" });
    rmSync(join(top, "gone", "b.md"));

    const found = await find(top, ids);

    expect(found.matches.map((one) => one.file)).toEqual(["kept/a.md"]);
    expect(found.scanned).toBe(1);
  });

  it("make no noise of their own where the project is no git checkout: git's complaint is not shown", async () => {
    const project = plainWith({ "a.md": "needle\n" });
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    };

    try {
      await find(project, ids);
    } finally {
      process.stderr.write = original;
    }

    expect(written.join("")).not.toContain("fatal");
  });

  it("are read from the project --project names, resolved from the working directory, else the working directory itself", async () => {
    const top = plainWith({ "sub/a.md": "needle\n", "b.md": "needle\n" });

    said.length = 0;
    const sub = (await evalFindProvenanceCommand(contextOf(top, { ...ids, project: "sub" })))
      .result as { matches: { file: string }[] };
    const whole = (await evalFindProvenanceCommand(contextOf(top, ids))).result as {
      matches: { file: string }[];
    };

    expect(sub.matches.map((one) => one.file)).toEqual(["a.md"]);
    expect(whole.matches.map((one) => one.file).sort()).toEqual(["b.md", "sub/a.md"]);
  });
});

describe("how an id is told from the text around it", () => {
  it("is a whole token: whitespace and quotes, commas, semicolons, brackets, angle brackets, equals signs and colons end one", async () => {
    const text = [
      "needle",
      'x="needle"',
      "`needle`",
      "a,needle,b",
      "a;needle;b",
      "f(needle)",
      "[needle]",
      "{needle}",
      "<needle>",
      "k=needle",
      "k:needle",
      "'needle'",
    ].join("\n");
    const project = plainWith({ "a.md": text });

    const found = await find(project, { execution: ["needle"] });

    expect(found.matches.map((one) => one.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("is never part of a longer token: a prefix, a suffix, a path or a longer id does not name it", async () => {
    const project = plainWith({
      "a.md": ["needles", "xneedle", "a/needle", "needle-2", "needle.", "pre-needle"].join("\n"),
    });

    expect((await find(project, { execution: ["needle"] })).matches).toEqual([]);
  });

  it("names an id once for each place it stands in, and an id both an execution and a thread under each kind", async () => {
    const project = plainWith({ "a.md": "shared shared\nother\nshared\n" });

    const found = await find(project, { execution: ["shared"], thread: ["shared"] });

    expect(found.matches.map((one) => `${String(one.line)} ${one.kind}`)).toEqual([
      "1 execution",
      "1 thread",
      "1 execution",
      "1 thread",
      "3 execution",
      "3 thread",
    ]);
  });

  it("is a tenant's own, by the key that names it: tenantId with quotes or none, quoted values only, never an id that merely starts like it", async () => {
    const project = plainWith({
      "a.json": [
        '{"tenantId":"acme"}',
        "tenantId: 'acme'",
        'tenantId : "acme"',
        "'tenantId': 'acme'",
        "tenantId: acme",
        '{"tenantId":"acme2"}',
        '{"tenant":"acme"}',
        '{"tenantId":"xacme"}',
        '{"tenantId":"other"}',
        "acme",
      ].join("\n"),
    });

    const found = await find(project, { tenant: ["acme"] });

    expect(found.matches.map((one) => one.line)).toEqual([1, 2, 3, 4]);
    expect(found.matches.every((one) => one.kind === "tenant" && one.id === "acme")).toBe(true);
  });

  it("takes no tenant where none was asked for: an empty tenantId is nothing to find", async () => {
    const project = plainWith({ "a.json": '{"tenantId":""}\n{"tenantId":"x"}\nneedle\n' });

    const found = await find(project, { execution: ["needle"] });

    expect(found.matches.map((one) => one.kind)).toEqual(["execution"]);
  });

  it("takes any of the tenants given, each as itself: a dot is no wildcard", async () => {
    const project = plainWith({
      "a.json": [
        '{"tenantId":"a.b"}',
        '{"tenantId":"aXb"}',
        '{"tenantId":"c+d"}',
        '{"tenantId":"ccd"}',
        '{"tenantId":"e"}',
      ].join("\n"),
    });

    const found = await find(project, { tenant: ["a.b", "c+d"] });

    expect(found.matches.map((one) => [one.line, one.id])).toEqual([
      [1, "a.b"],
      [3, "c+d"],
    ]);
  });
});

describe("what is said", () => {
  it("is each place as file, line, kind and id, never the line's text, then how many places in how many files", async () => {
    const project = plainWith({
      "a.md": "secret text with needle\n\nneedle again\n",
      "b.md": "needle\n",
    });

    const found = await find(project, { execution: ["needle"] });

    expect(said).toEqual([
      "a.md:1 execution needle",
      "a.md:3 execution needle",
      "b.md:1 execution needle",
      "3 place(s) in 2 file(s): a promoted case holds surrogates, not the person's data — decide whether to keep or drop each",
    ]);
    expect(said.join("\n")).not.toContain("secret text");
    expect(found.matches).toHaveLength(3);
  });

  it("is that no file names what the erasure reached, with the files read, where none does", async () => {
    const project = plainWith({ "a.md": "nothing\n", "b.txt": "needle", "c.json": "{}" });

    const found = await find(project, { execution: ["needle"] });

    expect(said).toEqual(["no file of the project names what the erasure reached (2 files read)"]);
    expect(found).toEqual({ scanned: 2, matches: [] });
  });
});
