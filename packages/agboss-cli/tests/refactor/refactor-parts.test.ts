/**
 * #1625 AC2 / AC3 — the parts of rename and remove one by one: the check of the edited project (what it copies, what it
 * says, what it leaves), the names, the grouping of edits, the files that move, the relative paths that follow them,
 * the unwiring of a class and what a workspace refuses.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { runCli } from "../../src/cli/run-cli.js";
import type { CliError } from "../../src/cli/errors.js";
import { applyEdits, byFile } from "../../src/refactor/edits.js";
import { isInside, isUnder, realOf } from "../../src/refactor/inside.js";
import { moveCandidates, planMoves, renamedPath } from "../../src/refactor/moves.js";
import { pascalOf, stemOf, suffixOf, validNewName } from "../../src/refactor/names.js";
import { specifierEdits } from "../../src/refactor/specifiers.js";
import { unwireEdits, withoutUnusedImport } from "../../src/refactor/unwire.js";
import { verifyVirtualProject } from "../../src/refactor/verify-virtual.js";
import { VirtualWorkspace } from "../../src/refactor/virtual-workspace.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

type Run = typeof runCli;
interface Call {
  readonly argv: readonly string[];
  readonly io: Parameters<Run>[1];
  readonly seen: Record<string, string>;
}

/** The files under `dir`, relative, as the fake check saw them. */
const tree = (dir: string, at = ""): string[] =>
  readdirSync(join(dir, at), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? tree(dir, join(at, entry.name)) : [join(at, entry.name)],
  );

/** A check that records what it was given and what the staged project held, and answers `code` with `out`. */
function fakeCheck(code: number, out = "", err = ""): { run: Run; calls: Call[] } {
  const calls: Call[] = [];
  const run: Run = (argv, io) => {
    const seen = Object.fromEntries(
      tree(io.cwd).map((file) => [file, readFileSync(join(io.cwd, file), "utf8")]),
    );
    calls.push({ argv, io, seen });
    io.stdout.write(out.slice(0, 3));
    io.stdout.write(out.slice(3));
    io.stderr.write(err.slice(0, 2));
    io.stderr.write(err.slice(2));
    return Promise.resolve(code);
  };
  return { run, calls };
}

const baseIo = {
  stdout: { write: () => true },
  stderr: { write: () => true },
  env: { A: "1" },
  cwd: "/x",
};

const problemsOfOut = async (out: string, err = ""): Promise<unknown> => {
  const root = freshRoot("verify-problems");
  writeFiles(root, { "package.json": "{}" });
  const error = (await verifyVirtualProject(
    new VirtualWorkspace(root),
    { ...baseIo, cwd: root },
    fakeCheck(3, out, err).run,
  ).catch((one: unknown) => one)) as CliError;
  return error.advice.details?.problems;
};

describe("AC2/AC3: the check of the edited project", () => {
  it("AC3: it runs agboss check --json --quiet in a copy: the project without its dependencies and caches, the edits in, the deletions out", async () => {
    const root = freshRoot("verify");
    writeFiles(root, {
      "package.json": "{}",
      "src/a.ts": "A",
      "src/gone.ts": "G",
      "node_modules/x/index.js": "N",
      ".git/HEAD": "H",
      "dist/out.js": "D",
      "coverage/c.json": "C",
      ".stryker-tmp/s": "S",
      ".scaffold-tmp/t": "T",
      ".agboss/keep.txt": "K",
    });
    const workspace = new VirtualWorkspace(root);
    workspace.write("src/a.ts", "A2");
    workspace.write("src/deep/new.ts", "NEW");
    workspace.delete("src/gone.ts");
    const { run, calls } = fakeCheck(0);

    await verifyVirtualProject(workspace, { ...baseIo, cwd: root }, run);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(["check", "--json", "--quiet"]);
    expect(calls[0]?.seen).toEqual({
      "package.json": "{}",
      "src/a.ts": "A2",
      "src/deep/new.ts": "NEW",
    });
    expect(calls[0]?.io.cwd.startsWith(join(root, ".agboss", "refactor-"))).toBe(true);
    // the real tree is as it was, and the copy is gone
    expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("A");
    expect(existsSync(join(root, "src/gone.ts"))).toBe(true);
    expect(readdirSync(join(root, ".agboss"))).toEqual(["keep.txt"]);
  });

  it("AC3: a project that had no .agboss has none after", async () => {
    const root = freshRoot("verify-fresh");
    writeFiles(root, { "package.json": "{}" });

    await verifyVirtualProject(
      new VirtualWorkspace(root),
      { ...baseIo, cwd: root },
      fakeCheck(0).run,
    );

    expect(existsSync(join(root, ".agboss"))).toBe(false);
  });

  it("AC3: the call gets copies of the environment (the trusted one when there is one), no terminal, and registerTypeScript only when given", async () => {
    const root = freshRoot("verify-io");
    writeFiles(root, { "package.json": "{}" });
    const env = { A: "1" };
    const trusted = { T: "2" };
    const first = fakeCheck(0);
    const second = fakeCheck(0);

    await verifyVirtualProject(
      new VirtualWorkspace(root),
      {
        ...baseIo,
        cwd: root,
        env,
        trustedEnv: trusted,
        registerTypeScript: false,
        stdinIsTTY: true,
      },
      first.run,
    );
    await verifyVirtualProject(
      new VirtualWorkspace(root),
      { ...baseIo, cwd: root, env },
      second.run,
    );

    const [one] = first.calls;
    expect(one?.io.env).toEqual({ A: "1" });
    expect(one?.io.env).not.toBe(env);
    expect(one?.io.trustedEnv).toEqual({ T: "2" });
    expect(one?.io.trustedEnv).not.toBe(trusted);
    expect(one?.io.stdinIsTTY).toBe(false);
    expect(one?.io.registerTypeScript).toBe(false);
    expect(second.calls[0]?.io.trustedEnv).toEqual({ A: "1" });
    expect(second.calls[0]?.io).not.toHaveProperty("registerTypeScript");
  });

  it("AC3: a check that fails is refactor.breaks-graph (exit 3) with its hint, and the copy is removed all the same", async () => {
    const root = freshRoot("verify-fail");
    writeFiles(root, { "package.json": "{}" });

    const error = await verifyVirtualProject(
      new VirtualWorkspace(root),
      { ...baseIo, cwd: root },
      fakeCheck(3, "x").run,
    ).catch((one: unknown) => one as CliError);

    expect(error).toMatchObject({
      kind: "language",
      code: "refactor.breaks-graph",
      message: "the project after the change does not pass agboss check; nothing was written",
      advice: { hint: "keep the component, or remove what reads it first" },
    });
    expect(existsSync(join(root, ".agboss"))).toBe(false);
  });

  const problemsOf = async (out: string, err = ""): Promise<unknown> => problemsOfOut(out, err);
  it("AC3: the problems are the envelope's result problems, else its error's, else its message, else the lines the check printed", async () => {
    expect(
      await problemsOf(
        JSON.stringify({
          result: { problems: [{ a: 1 }, "b"] },
          error: { details: { problems: ["no"] }, message: "no" },
        }),
      ),
    ).toEqual(['{"a":1}', '"b"']);
    expect(
      await problemsOf(
        JSON.stringify({
          result: { problems: [] },
          error: { details: { problems: ["e1"] }, message: "m" },
        }),
      ),
    ).toEqual(['"e1"']);
    expect(
      await problemsOf(
        JSON.stringify({ result: {}, error: { details: { problems: [] }, message: "just this" } }),
      ),
    ).toEqual(["just this"]);
    expect(
      await problemsOf(JSON.stringify({ result: { problems: "text" }, error: { message: "msg" } })),
    ).toEqual(["msg"]);
    expect(await problemsOf("not json\n\n  \nsecond", "err one\n")).toEqual([
      "not json",
      "second",
      "err one",
    ]);
    expect(await problemsOf(JSON.stringify({ ok: false }), "")).toEqual(['{"ok":false}']);
    expect(await problemsOf('{\n  "ok": false\n}', "noise")).toEqual(['{"ok":false}']);
  });
});

describe("AC3: the check of the edited project, the corners", () => {
  it("AC3: an envelope with an error and no result, or a result and no error, gives the problems it has", async () => {
    expect(
      await problemsOfOut(JSON.stringify({ error: { details: { problems: ["only e"] } } })),
    ).toEqual(['"only e"']);
    expect(await problemsOfOut(JSON.stringify({ result: { problems: ["only r"] } }))).toEqual([
      '"only r"',
    ]);
    expect(await problemsOfOut(JSON.stringify({ error: { message: "m" } }))).toEqual(["m"]);
    expect(await problemsOfOut(JSON.stringify({ result: {} }))).toEqual(['{"result":{}}']);
  });

  it("AC3: a deletion of a file the copy does not have is no failure; a project root is never removed", async () => {
    const root = freshRoot("verify-corner");
    writeFiles(root, { "package.json": "{}" });
    const workspace = new VirtualWorkspace(root);
    workspace.delete("never-was.ts");

    await verifyVirtualProject(workspace, { ...baseIo, cwd: root }, fakeCheck(0).run);

    expect(existsSync(join(root, "package.json"))).toBe(true);
    expect(existsSync(join(root, ".agboss"))).toBe(false);
  });

  it("AC3: a stage that is already gone when the cleanup runs does not mask the check's own error", async () => {
    const root = freshRoot("verify-gone");
    writeFiles(root, { "package.json": "{}", ".agboss/keep.txt": "K" });
    const run: Run = (_argv, io) => {
      rmSync(io.cwd, { recursive: true });
      return Promise.resolve(1);
    };

    const error = (await verifyVirtualProject(
      new VirtualWorkspace(root),
      { ...baseIo, cwd: root },
      run,
    ).catch((one: unknown) => one)) as CliError;

    expect(error.code).toBe("refactor.breaks-graph");
    expect(readdirSync(join(root, ".agboss"))).toEqual(["keep.txt"]);
  });

  it("AC3: when the copy cannot be made the error is the reason, not a second one from the cleanup", async () => {
    const root = freshRoot("verify-blocked");
    writeFiles(root, { "package.json": "{}", ".agboss": "a file, not a folder" });

    const error = (await verifyVirtualProject(
      new VirtualWorkspace(root),
      { ...baseIo, cwd: root },
      fakeCheck(0).run,
    ).catch((one: unknown) => one)) as NodeJS.ErrnoException;

    expect(error.code).toMatch(/ENOTDIR|EEXIST/u);
    expect(readFileSync(join(root, ".agboss"), "utf8")).toBe("a file, not a folder");
  });
});

describe("AC2: names", () => {
  const refuse = (name: string, decorator: string): CliError | undefined => {
    try {
      validNewName(name, decorator);
    } catch (error) {
      return error as CliError;
    }
    return undefined;
  };

  it("AC2: a name that is not kebab-case, and a name without the kind, are told apart, each with its sentence and hint", () => {
    expect(refuse("Intake-Agent", "Agent")).toMatchObject({
      kind: "usage",
      code: "refactor.invalid-name",
      message: "Intake-Agent is not a kebab-case name",
      advice: { hint: "name it <words>-agent" },
    });
    expect(refuse("intake-agent!", "Agent")?.message).toBe(
      "intake-agent! is not a kebab-case name",
    );
    expect(refuse("intake", "Agent")).toMatchObject({
      code: "refactor.invalid-name",
      message: "intake does not end with the kind of the component (agent)",
      advice: { hint: "name it <words>-agent" },
    });
    expect(refuse("agent", "Agent")?.message).toBe(
      "agent does not end with the kind of the component (agent)",
    );
    expect(refuse("intake-agent", "Agent")).toBeUndefined();
  });

  it("AC2: the stem, the suffix and the class name", () => {
    expect(suffixOf("WorkflowStart")).toBe("-workflow-start");
    expect(stemOf("a-b-agent", "Agent")).toBe("a-b");
    expect(pascalOf("a-b-agent")).toBe("ABAgent");
  });
});

describe("AC2: edits, moves and the paths that follow them", () => {
  it("AC2: edits are grouped by their file, in the order given", () => {
    const edits = [
      { file: "a", start: 0, end: 1, text: "1" },
      { file: "b", start: 0, end: 1, text: "2" },
      { file: "a", start: 2, end: 3, text: "3" },
    ];

    expect([...byFile(edits)]).toEqual([
      ["a", [edits[0], edits[2]]],
      ["b", [edits[1]]],
    ]);
    expect(applyEdits("xyz", [])).toBe("xyz");
  });

  it("AC2: a test of the kind, .test.ts or .test.tsx, anywhere, is the component's; a file already at its name stays unmoved", () => {
    const all = [
      "src/a/x.agent.ts",
      "tests/b/x.agent.test.tsx",
      "tests/b/x.tool.test.ts",
      "src/c/x.prompt.md",
    ];
    const found = moveCandidates(all, "src/a/x.agent.ts", "x", "agent");
    const workspace = new VirtualWorkspace(freshRoot("moves"));

    expect(found).toEqual(["src/a/x.agent.ts", "tests/b/x.agent.test.tsx"]);
    expect(planMoves(workspace, found, "x", "x").moves.size).toBe(0);
    expect([...planMoves(workspace, found, "x", "y").moves.values()]).toEqual([
      "src/a/y.agent.ts",
      "tests/b/y.agent.test.tsx",
    ]);
  });

  const moves = new Map([
    ["src/a/old.agent.ts", "src/a/new.agent.ts"],
    ["src/a/old.json", "src/a/new.json"],
  ]);

  it("AC2: .js, .mjs and .cjs specifiers name .ts, .mts and .cts files and keep their own extension", () => {
    const moved = new Map([
      ["src/a/old.mts", "src/a/new.mts"],
      ["src/a/old.cts", "src/a/new.cts"],
      ["src/a/old.ts", "src/a/new.ts"],
    ]);
    const text = 'import "./old.mjs";\nimport "./old.cjs";\nimport "./old.js";\nimport "./old";\n';

    expect(applyEdits(text, specifierEdits("src/a/u.ts", "src/a/u.ts", text, moved))).toBe(
      'import "./new.mjs";\nimport "./new.cjs";\nimport "./new.js";\nimport "./old";\n',
    );
  });

  it("AC2: ./ and ../ paths follow a moved file, a path to a file that stays is left, other text is left", () => {
    const text =
      'a("./old.json");\nb("../a/old.agent.js");\nc("./stay.js");\nd("old.agent.js");\ne("");\nf(".old.json");\n';

    expect(applyEdits(text, specifierEdits("src/a/u.ts", "src/a/u.ts", text, moves))).toBe(
      'a("./new.json");\nb("./new.agent.js");\nc("./stay.js");\nd("old.agent.js");\ne("");\nf(".old.json");\n',
    );
  });

  it("AC2: a file that moves to another folder has every relative path rewritten from there, an unchanged text untouched", () => {
    const text = 'import "./a.js";\nimport "../b/c.js";\nimport "./data.json";\n';

    expect(applyEdits(text, specifierEdits("src/x/u.ts", "src/y/z/u.ts", text, new Map()))).toBe(
      'import "../../x/a.js";\nimport "../../b/c.js";\nimport "../../x/data.json";\n',
    );
    const same = 'import "../x/a.js";\n';
    expect(specifierEdits("src/x/u.ts", "src/y/u.ts", same, new Map())).toEqual([]);
  });
});

describe("AC2: the corners of the paths that follow a move", () => {
  it("AC2: a path to a file that stays, from a file that stays in its folder, is not touched even when it is written unnormalized", () => {
    const text = 'import "./a/../b.js";\nimport "./c.js";\n';

    expect(specifierEdits("src/x/u.ts", "src/x/u.ts", text, new Map())).toEqual([]);
  });

  it("AC2: the extension of the moved file is the one the specifier names, whatever folder it moved to", () => {
    const moved = new Map([
      ["src/a/old.ts", "src/lib.tsx/new.ts"],
      ["src/a/old.mts", "src/a/new.mts"],
    ]);
    const text = 'import "./old.js";\nimport "./old.mjs";\n';

    expect(applyEdits(text, specifierEdits("src/a/u.ts", "src/a/u.ts", text, moved))).toBe(
      'import "../lib.tsx/new.js";\nimport "./new.mjs";\n',
    );
  });

  it("AC2: a directory whose name has .js in it is no file extension", () => {
    const moved = new Map([["src/a.jsdir/old.ts", "src/a.jsdir/new.ts"]]);
    const text = 'import "./a.jsdir/old.js";\n';

    expect(applyEdits(text, specifierEdits("src/u.ts", "src/u.ts", text, moved))).toBe(
      'import "./a.jsdir/new.js";\n',
    );
  });
});

describe("AC3: unwiring", () => {
  const unwire = (text: string, name = "T"): string =>
    withoutUnusedImport("a.ts", applyEdits(text, unwireEdits("a.ts", text, name)), name);

  it("AC3: only an array of a decorator's options, and only the class itself, is unwired", () => {
    const text =
      "@Agent({ tools: [T, U] })\nclass A {}\nconst plain = [T];\n@Agent({ tools: [TT, T] })\nclass B {}\n@Agent({ tools: [t] })\nclass C {}\n";

    expect(applyEdits(text, unwireEdits("a.ts", text, "T"))).toBe(
      "@Agent({ tools: [U] })\nclass A {}\nconst plain = [T];\n@Agent({ tools: [TT] })\nclass B {}\n@Agent({ tools: [t] })\nclass C {}\n",
    );
    expect(unwireEdits("a.ts", "const x = 1;\n", "T")).toEqual([]);
  });

  it("AC3: the lone element of an array with a trailing comma, and one between two, go with their comma", () => {
    expect(
      applyEdits(
        "@A({ a: [T,] })\nclass X {}\n",
        unwireEdits("a.ts", "@A({ a: [T,] })\nclass X {}\n", "T"),
      ),
    ).toBe("@A({ a: [] })\nclass X {}\n");
    expect(
      applyEdits(
        "@A({ a: [P, T, Q] })\nclass X {}\n",
        unwireEdits("a.ts", "@A({ a: [P, T, Q] })\nclass X {}\n", "T"),
      ),
    ).toBe("@A({ a: [P, Q] })\nclass X {}\n");
  });

  it("AC3: a side branch is .onRoute(toX(T)…) at the head of its chain and nothing else", () => {
    const flow = (inner: string, method = "onRoute"): string =>
      `const f = s\n  .${method}(${inner})\n  .onRoute(toAgent(O).toFinish(F));\n`;

    expect(unwire(flow("toAgent(T).toFinish(F)"))).toBe(
      "const f = s\n  .onRoute(toAgent(O).toFinish(F));\n",
    );
    expect(unwire(flow("toAction(T)"))).toBe("const f = s\n  .onRoute(toAgent(O).toFinish(F));\n");
    for (const kept of [
      flow("toAgent(U).toFinish(F)"),
      flow("agent(T).toFinish(F)"),
      flow("toAgent(U, T).toFinish(F)".replace("U, T", "U")),
      flow("toAgent(T).toFinish(F)", "onFail"),
      flow("x.y(T)"),
      flow("toAgent(T).toFinish(F)".replace("toAgent(T)", "T")),
    ])
      expect(unwire(kept, "T")).toBe(kept);
    expect(unwire(flow("toAgent(U, T).toFinish(F)"))).toBe(
      "const f = s\n  .onRoute(toAgent(O).toFinish(F));\n",
    );
  });

  it("AC3: an import goes whole when its only name goes, a name in the middle, first and last go with one comma, a default stays", () => {
    expect(unwire('import { T } from "./t.js";\nconst a = 1;\n')).toBe("const a = 1;\n");
    expect(unwire('import { T } from "./t.js";')).toBe("");
    expect(unwire('import { T, U } from "./t.js";\n')).toBe('import { U } from "./t.js";\n');
    expect(unwire('import { U, T } from "./t.js";\n')).toBe('import { U } from "./t.js";\n');
    expect(unwire('import { U, T, V } from "./t.js";\n')).toBe('import { U, V } from "./t.js";\n');
    expect(unwire('import D, { T } from "./t.js";\n')).toBe('import D, {  } from "./t.js";\n');
    expect(unwire('import * as ns from "./t.js";\nconst x = 1;\n')).toBe(
      'import * as ns from "./t.js";\nconst x = 1;\n',
    );
    expect(unwire('import D from "./t.js";\n')).toBe('import D from "./t.js";\n');
    expect(unwire('import { T as Z } from "./t.js";\n')).toBe('import { T as Z } from "./t.js";\n');
    expect(unwire('import { T } from "./t.js";\nexport const keep = [T];\n')).toBe(
      'import { T } from "./t.js";\nexport const keep = [T];\n',
    );
    expect(unwire("export const x = 1;\n")).toBe("export const x = 1;\n");
  });
});

describe("AC3: the workspace", () => {
  it("AC3: a deletion and a creation are told apart from an edit; a file written as it is is no change; paths come back sorted", () => {
    const root = freshRoot("ws-parts");
    writeFiles(root, { "b.ts": "B", "a.ts": "A", "c.ts": "C", "d.ts": "D", "dir/x": "" });
    const workspace = new VirtualWorkspace(root);

    workspace.write("c.ts", "C2");
    workspace.write("a.ts", "A");
    workspace.delete("d.ts");
    workspace.delete("b.ts");
    workspace.delete("never-was.ts");
    workspace.write("z.ts", "Z");
    workspace.write("y.ts", "Y");

    expect(workspace.changes()).toEqual({
      created: ["y.ts", "z.ts"],
      modified: ["c.ts"],
      deleted: ["b.ts", "d.ts"],
    });
    expect(workspace.read("dir")).toBeUndefined();
    expect(workspace.read("b.ts")).toBeUndefined();
    expect(workspace.exists("c.ts")).toBe(true);
    expect(workspace.exists("b.ts")).toBe(false);
    expect(workspace.read("a.ts")).toBe("A");
  });

  it("AC3: an untouched file reads as it is on disk, a file written reads as written, one deleted reads as none; changes come back sorted", () => {
    const root = freshRoot("ws-read");
    writeFiles(root, { "keep.txt": "on disk", "b.ts": "1", "a.ts": "1" });
    const workspace = new VirtualWorkspace(root);

    workspace.write("b.ts", "2");
    workspace.write("a.ts", "2");
    workspace.write("y.ts", "n");
    workspace.write("x.ts", "n");
    workspace.delete("keep.txt");

    expect(workspace.read("keep.txt")).toBeUndefined();
    expect(new VirtualWorkspace(root).read("keep.txt")).toBe("on disk");
    expect(typeof new VirtualWorkspace(root).read("keep.txt")).toBe("string");
    expect(workspace.changes()).toEqual({
      created: ["x.ts", "y.ts"],
      modified: ["a.ts", "b.ts"],
      deleted: ["keep.txt"],
    });
  });

  it("AC3: an absolute path is refused even when it is inside the root, with its code and sentence", () => {
    const root = freshRoot("ws-abs");
    const workspace = new VirtualWorkspace(root);

    const error = ((): CliError => {
      try {
        workspace.write(join(root, "x.ts"), "x");
      } catch (one) {
        return one as CliError;
      }
      throw new Error("not refused");
    })();

    expect(error).toMatchObject({
      kind: "usage",
      code: "refactor.path-outside",
      message: `${JSON.stringify(join(root, "x.ts"))} is outside the project: nothing was written`,
    });
    expect(() => {
      workspace.write("..sibling/x.ts", "x");
    }).not.toThrow();
  });

  it("AC3: where a path really is: a symlink resolves, a path to be made by its nearest folder", () => {
    const root = freshRoot("real");
    const other = freshRoot("real-other");
    mkdirSync(join(root, "a"));
    symlinkSync(other, join(root, "a/link"));

    expect(realOf(join(root, "a/link/new/deeper.ts"))).toBe(join(realOf(other), "new/deeper.ts"));
    expect(realOf(join(root, "a/nope"))).toBe(join(realOf(root), "a/nope"));
    expect(isInside(root, join(root, "a/nope"))).toBe(true);
    expect(isInside(root, join(root, "a/link/x"))).toBe(false);
    expect(isInside(root, dirname(root))).toBe(false);
    expect(isInside(root, root)).toBe(true);
    writeFileSync(join(root, "f"), "");
    expect(isInside(root, join(root, "f"))).toBe(true);
  });
});

describe("AC2: what a moved file's other paths become", () => {
  it("AC2: a path that is no source file keeps its own extension when its file moves; a path that moved nowhere, from a file that moved, still follows it", () => {
    const moved = new Map([["src/a/x.md", "src/b/x.txt"]]);
    const text = 'import "./x.md";\nimport "./keep.js";\n';

    expect(applyEdits(text, specifierEdits("src/a/u.ts", "src/a/u.ts", text, moved))).toBe(
      'import "../b/x.txt";\nimport "./keep.js";\n',
    );
    expect(applyEdits(text, specifierEdits("src/a/u.ts", "src/c/u.ts", text, new Map()))).toBe(
      'import "../a/x.md";\nimport "../a/keep.js";\n',
    );
  });
});

describe("AC3: the corners of unwiring", () => {
  const unwired = (text: string, name = "T"): string =>
    withoutUnusedImport("a.ts", applyEdits(text, unwireEdits("a.ts", text, name)), name);
  const edits = (text: string): number => unwireEdits("a.ts", text, "T").length;

  it("AC3: only a call named toX counts as the head of a side branch; a name that merely ends so, a call of a call, a bare value and a missing argument do not", () => {
    const route = (inner: string): string => `s.onRoute(${inner});\n`;

    expect(edits(route("toAgent(T)"))).toBe(1);
    for (const kept of ["xtoAgent(T)", "to(T)", "tOAgent(T)", "f()(T)", "T", "toAgent", "a.b"])
      expect(edits(route(kept)), kept).toBe(0);
    expect(edits("s.onRoute();\n")).toBe(0);
    expect(edits("s.onRoute(toAgent(T), 1);\n")).toBe(1);
    expect(edits("onRoute(toAgent(T));\n")).toBe(0);
  });

  it("AC3: the comma of a lone element goes only when it is its own, not one that follows the array", () => {
    const text = (inside: string, after = ""): string =>
      `@A({ a: [${inside}]${after} })\nclass X {}\n`;
    const cut = (source: string): string => applyEdits(source, unwireEdits("a.ts", source, "T"));

    expect(cut(text("T ,"))).toBe(text(""));
    expect(cut(text("T,"))).toBe(text(""));
    expect(cut(text("T", ", b: [Q]"))).toBe(text("", ", b: [Q]"));
    expect(cut(text("T"))).toBe(text(""));
  });

  it("AC3: a call chain is followed through its property accesses only: a call of a call or an element access ends it", () => {
    for (const kept of ["toAgent(X)(T)", "toAgent(X)[1](T)", "x[toAgent](T)", "toAgent(X).run(T)"])
      expect(edits(`s.onRoute(${kept});\n`), kept).toBe(0);
    expect(edits("s.onRoute(toAgent(T).a().b());\n")).toBe(1);
  });

  it("AC3: an import is read as an import only: a side-effect import, an export from, other statements and a default import are left; one on the same line as code loses no code", () => {
    expect(unwired('import "./side.js";\nexport { T } from "./x.js";\nconst a = 1;\n')).toBe(
      'import "./side.js";\nexport { T } from "./x.js";\nconst a = 1;\n',
    );
    expect(unwired('import { T } from "./t.js";const a = 1;\n')).toBe("const a = 1;\n");
    expect(unwired('import { T } from "./t.js";\nconst a = 1;\n')).toBe("const a = 1;\n");
    expect(
      unwired(
        'import { T, U } from "./t.js";\nimport { V } from "./v.js";\nexport const x = [U, V];\n',
      ),
    ).toBe('import { U } from "./t.js";\nimport { V } from "./v.js";\nexport const x = [U, V];\n');
    expect(unwired('const first = 1;\nimport { T } from "./t.js";\n')).toBe("const first = 1;\n");
  });
});

describe("AC3: confinement by the rules of each platform's paths", () => {
  it.each([
    ["C:\\p", "D:\\x", false, "another drive: relative() answers the absolute target"],
    ["C:\\p", "\\\\srv\\share\\x", false, "a UNC share: relative() answers the absolute target"],
    ["C:\\p", "C:\\", false, "the drive's root climbs out"],
    ["C:\\p", "C:\\x", false, "a sibling: ..\\x, split on the backslash"],
    ["C:\\p", "C:\\p\\..x", true, "a name that starts with two dots is no climb"],
    ["C:\\p", "C:\\p\\a\\b", true, "a folder under the root"],
    ["C:\\p", "C:\\p", true, "the root itself"],
  ] as const)("AC3: win32 %s vs %s is %s (%s)", (root, target, inside, _why) => {
    expect(isUnder(win32, root, target)).toBe(inside);
  });

  it.each([
    ["/p", "/x", false, "a sibling"],
    ["/p", "/", false, "the root of the disk climbs out"],
    ["/p", "/px", false, "a name that only starts like the root"],
    ["/p", "/p/..x", true, "a name that starts with two dots is no climb"],
    ["/p", "/p/a/b", true, "a folder under the root"],
    ["/p", "/p", true, "the root itself"],
  ] as const)("AC3: posix %s vs %s is %s (%s)", (root, target, inside, _why) => {
    expect(isUnder(posix, root, target)).toBe(inside);
  });
});

describe("AC3: a dangling symlink is judged by its target", () => {
  it("AC3: a dangling link to a file outside is outside, so a write through it is refused", () => {
    const root = freshRoot("dangling-out");
    const other = freshRoot("dangling-out-target");
    symlinkSync(join(other, "x.json"), join(root, "out.json"));

    expect(realOf(join(root, "out.json"))).toBe(join(realOf(other), "x.json"));
    expect(isInside(root, join(root, "out.json"))).toBe(false);
    const workspace = new VirtualWorkspace(root);
    expect(() => {
      workspace.write("out.json", "{}");
    }).toThrow(expect.objectContaining({ code: "refactor.path-outside" }) as Error);
  });

  it("AC3: a dangling link to a place inside is inside (a write through it stays in the project): allowed", () => {
    const root = freshRoot("dangling-in");
    mkdirSync(join(root, "a"));
    symlinkSync("../b/later.json", join(root, "a/in.json"));

    expect(realOf(join(root, "a/in.json"))).toBe(join(realOf(root), "b/later.json"));
    expect(isInside(root, join(root, "a/in.json"))).toBe(true);
  });

  it("AC3: a dangling link's relative target is read from the folder the link really is in, not from the path's text", () => {
    const root = freshRoot("dangling-via");
    const other = freshRoot("dangling-via-target");
    symlinkSync(other, join(root, "via"));
    symlinkSync("../y.json", join(other, "l.json"));

    expect(realOf(join(root, "via/l.json"))).toBe(join(dirname(realOf(other)), "y.json"));
  });

  it("AC3: a chain of dangling links is followed to its end: one that ends outside is outside", () => {
    const root = freshRoot("dangling-chain");
    const other = freshRoot("dangling-chain-target");
    symlinkSync(join(other, "gone.json"), join(root, "second.json"));
    symlinkSync("second.json", join(root, "first.json"));

    expect(isInside(root, join(root, "first.json"))).toBe(false);
    expect(realOf(join(root, "first.json"))).toBe(join(realOf(other), "gone.json"));
  });

  it("AC3: a loop of links has no real path (ELOOP) and is never inside", () => {
    const root = freshRoot("loop");
    symlinkSync("b", join(root, "a"));
    symlinkSync("a", join(root, "b"));

    expect(() => realOf(join(root, "a"))).toThrow(
      expect.objectContaining({ code: "ELOOP" }) as Error,
    );
    expect(isInside(root, join(root, "a"))).toBe(false);
  });
});
