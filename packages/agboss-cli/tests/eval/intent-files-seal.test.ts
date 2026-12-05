/**
 * #1449: the intent change files of a project — each that reads is a protected item, each that does not is a problem the gate
 * reports, never a silent skip; #1031: the files a migration puts back as they were.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  intentItemIdOf,
  intentSurfaceOf,
  parseIntentChange,
} from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import { readIntentFiles } from "../../src/eval/intent-files.js";
import { restoreSealed, seal } from "../../src/eval/migrate-cases-seal.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const projectWith = (files: Record<string, string>): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-intent-files-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const intentText = (workflow: string, id: string): string =>
  `id: ${id}\nworkflow: ${workflow}\nstatement: orders move\nscope:\n  cohorts: [region:eu]\n`;
const fileOf = (workflow: string, name: string): string =>
  `${INTENT_CHANGES_DIR}/${workflow}/${name}`;

describe("the intent change files of a project", () => {
  it("are none where the project has no folder of them", () => {
    const found = readIntentFiles(projectWith({ "package.json": "{}" }));

    expect(found).toEqual({ intents: new Map(), surfaces: [], files: new Map(), problems: [] });
  });

  it("are, each that reads, an item with its surface, its hash and where its file is, in the order of the workflows and the files", () => {
    const root = projectWith({
      [fileOf("w2", `b${INTENT_FILE_SUFFIX}`)]: intentText("w2", "b"),
      [fileOf("w1", `z${INTENT_FILE_SUFFIX}`)]: intentText("w1", "z"),
      [fileOf("w1", `a${INTENT_FILE_SUFFIX}`)]: intentText("w1", "a"),
      [`${INTENT_CHANGES_DIR}/README.md`]: "a file in the folder is no workflow",
    });

    const found = readIntentFiles(root);

    const parsed = (workflow: string, id: string) => {
      const read = parseIntentChange(intentText(workflow, id), { workflow, id });
      if (!read.ok) throw new Error(read.reason);
      return read.intent;
    };
    expect([...found.intents.keys()]).toEqual([
      "intent-change:w1/a",
      "intent-change:w1/z",
      "intent-change:w2/b",
    ]);
    for (const [workflow, id] of [
      ["w1", "a"],
      ["w1", "z"],
      ["w2", "b"],
    ] as const) {
      const intent = parsed(workflow, id);
      expect(found.intents.get(intentItemIdOf(intent))).toEqual({
        intent,
        hash: intentSurfaceOf(intent).hash,
      });
      expect(found.files.get(intentItemIdOf(intent))).toBe(
        fileOf(workflow, `${id}${INTENT_FILE_SUFFIX}`),
      );
    }
    expect(found.surfaces.map((one) => one.itemId)).toEqual([
      "intent-change:w1/a",
      "intent-change:w1/z",
      "intent-change:w2/b",
    ]);
    expect(found.problems).toEqual([]);
  });

  it("report a file that is not named as an intent change, by its path from the project's root, and read no more of it", () => {
    const root = projectWith({
      [fileOf("w1", "notes.yaml")]: "garbage: [",
      [fileOf("w1", `ok${INTENT_FILE_SUFFIX}`)]: intentText("w1", "ok"),
    });

    const found = readIntentFiles(root);

    expect(found.problems).toEqual([
      { file: fileOf("w1", "notes.yaml"), reason: `is not named <id>${INTENT_FILE_SUFFIX}` },
    ]);
    expect([...found.intents.keys()]).toEqual(["intent-change:w1/ok"]);
  });

  it("report a file that does not read, with the reason the reading gave, and keep the ones that do", () => {
    const bad = "id: other\nworkflow: w1\nstatement: x\nscope:\n  cohorts: [region:eu]\n";
    const root = projectWith({
      [fileOf("w1", `bad${INTENT_FILE_SUFFIX}`)]: bad,
      [fileOf("w1", `good${INTENT_FILE_SUFFIX}`)]: intentText("w1", "good"),
    });

    const found = readIntentFiles(root);

    const reading = parseIntentChange(bad, { workflow: "w1", id: "bad" });
    expect(reading.ok).toBe(false);
    expect(found.problems).toEqual([
      { file: fileOf("w1", `bad${INTENT_FILE_SUFFIX}`), reason: reading.ok ? "" : reading.reason },
    ]);
    expect([...found.intents.keys()]).toEqual(["intent-change:w1/good"]);
    expect(found.surfaces).toHaveLength(1);
    expect([...found.files.keys()]).toEqual(["intent-change:w1/good"]);
  });
});

describe("the files a migration puts back", () => {
  const contextOf = (values: Record<string, string> = {}): CommandContext =>
    asFixture<CommandContext>({ command: "eval migrate-cases", values, io: { cwd: "/" } });

  it("are the ledger, the registry and the policy, with the text each has now, and none where it is not there", () => {
    const root = projectWith({
      "eval/approvals.jsonl": "ledger",
      "gates.yaml": "policy",
    });

    const sealed = seal(contextOf(), root);

    expect([...sealed]).toEqual([
      [join(root, "eval", "approvals.jsonl"), "ledger"],
      [join(root, "signers.jsonl"), undefined],
      [join(root, "gates.yaml"), "policy"],
      [join(root, "gates.yml"), undefined],
    ]);
  });

  it("are those --ledger and --signers name, where they are given", () => {
    const root = projectWith({ "custom/l.jsonl": "ledger", "custom/s.jsonl": "signers" });

    const sealed = seal(contextOf({ ledger: "custom/l.jsonl", signers: "custom/s.jsonl" }), root);

    expect([...sealed].slice(0, 2)).toEqual([
      [join("/", "custom/l.jsonl"), undefined],
      [join("/", "custom/s.jsonl"), undefined],
    ]);
  });

  it("are left alone where nothing changed: nothing was touched", () => {
    const root = projectWith({ "gates.yaml": "policy" });
    const sealed = seal(contextOf(), root);

    expect(restoreSealed(sealed)).toBe(false);
    expect(readFileSync(join(root, "gates.yaml"), "utf8")).toBe("policy");
  });

  it("are written back as they were where they changed, and removed where they were not there before, and say that they were touched", () => {
    const root = projectWith({ "eval/approvals.jsonl": "ledger", "gates.yaml": "policy" });
    const sealed = seal(contextOf(), root);
    writeFileSync(join(root, "eval", "approvals.jsonl"), "tampered");
    writeFileSync(join(root, "signers.jsonl"), "created by the migration");
    writeFileSync(join(root, "gates.yml"), "created too");

    expect(restoreSealed(sealed)).toBe(true);

    expect(readFileSync(join(root, "eval", "approvals.jsonl"), "utf8")).toBe("ledger");
    expect(existsSync(join(root, "signers.jsonl"))).toBe(false);
    expect(existsSync(join(root, "gates.yml"))).toBe(false);
    expect(readFileSync(join(root, "gates.yaml"), "utf8")).toBe("policy");
    expect(restoreSealed(sealed)).toBe(false);
  });

  it("are written back where the migration deleted them", () => {
    const root = projectWith({ "gates.yaml": "policy" });
    const sealed = seal(contextOf(), root);
    rmSync(join(root, "gates.yaml"));

    expect(restoreSealed(sealed)).toBe(true);
    expect(readFileSync(join(root, "gates.yaml"), "utf8")).toBe("policy");
  });
});
