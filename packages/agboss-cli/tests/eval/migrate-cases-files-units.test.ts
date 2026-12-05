/**
 * #1031, #888: the datasets `agboss eval migrate-cases` reads and writes — the one reader of `casesFrom`, a JSONL line kept byte
 * for byte unless its record moved, YAML written whole, and a text that no longer says what the reader read is refused.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  readSource,
  textAfter,
  writeWhole,
  type DatasetSource,
} from "../../src/eval/migrate-cases-files.js";
import { RecordChange, type RecordOutcome } from "../../src/eval/migrate-cases-transform.js";

const projectWith = (files: Record<string, string>): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-migrate-files-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const outcome = (
  index: number,
  change: RecordChange,
  record?: Record<string, unknown>,
): RecordOutcome => ({
  index,
  name: `c${String(index)}`,
  change,
  fields: [],
  ...(record === undefined ? {} : { record }),
});

describe("a dataset read for a migration", () => {
  it("is its records, its text and its format: JSONL by the extension in any case, YAML otherwise", () => {
    const jsonl = ['{"name":"a"}', '{"name":"b"}'].join("\n");
    const root = projectWith({
      "data/cases.jsonl": `${jsonl}\n`,
      "data/UPPER.JSONL": `${jsonl}\n`,
      "data/cases.yaml": "- name: a\n- name: b\n",
      "data/cases.yml": "- name: a\n",
    });

    const lower = readSource(join(root, "data/cases.jsonl"), root);
    const upper = readSource(join(root, "data/UPPER.JSONL"), root);
    const yaml = readSource(join(root, "data/cases.yaml"), root);
    const yml = readSource(join(root, "data/cases.yml"), root);

    expect(lower).toEqual({
      file: join(root, "data/cases.jsonl"),
      format: "jsonl",
      text: `${jsonl}\n`,
      records: [{ name: "a" }, { name: "b" }],
    });
    expect((upper as DatasetSource).format).toBe("jsonl");
    expect((yaml as DatasetSource).format).toBe("yaml");
    expect((yaml as DatasetSource).records).toEqual([{ name: "a" }, { name: "b" }]);
    expect((yml as DatasetSource).format).toBe("yaml");
  });

  it("is a problem where the reader of cases says so: a file outside the project, or none", () => {
    const root = projectWith({ "a.jsonl": '{"name":"a"}\n' });
    const outside = projectWith({ "b.jsonl": '{"name":"b"}\n' });

    for (const file of [join(outside, "b.jsonl"), join(root, "missing.jsonl")]) {
      const read = readSource(file, root);

      expect(read).toEqual({ problem: expect.any(String) });
    }
  });

  it("counts a JSONL line that is blank for nothing: the lines the reader read are the lines there are", () => {
    const root = projectWith({ "a.jsonl": '\n{"name":"a"}\n   \n{"name":"b"}\r\n\n' });

    const read = readSource(join(root, "a.jsonl"), root);

    expect((read as DatasetSource).records).toEqual([{ name: "a" }, { name: "b" }]);
  });
});

describe("the text of a dataset after its outcomes", () => {
  const jsonl = (text: string): DatasetSource => ({
    file: "a.jsonl",
    format: "jsonl",
    text,
    records: [],
  });
  const yaml: DatasetSource = { file: "a.yaml", format: "yaml", text: "", records: [] };

  it("is, for YAML, the records that are kept, written whole, long lines not folded; a dropped record and one with no record are gone", () => {
    const long = "word ".repeat(40).trim();
    const text = textAfter(yaml, [
      outcome(0, RecordChange.Rewritten, { name: "a", task: long }),
      outcome(1, RecordChange.Dropped, { name: "dropped" }),
      outcome(2, RecordChange.Unchanged),
      outcome(3, RecordChange.Renamed, { name: "z" }),
    ]);

    expect(parse(text)).toEqual([{ name: "a", task: long }, { name: "z" }]);
    expect(text).toContain(long);
    expect(text.split("\n").filter((line) => line.includes("word")).length).toBe(1);
  });

  it("is, for JSONL, every line as it was where nothing moved", () => {
    const text = '{ "name": "a" }\n\n{"name":"b"  }\n';

    expect(
      textAfter(jsonl(text), [
        outcome(0, RecordChange.Unchanged),
        outcome(1, RecordChange.Unchanged),
      ]),
    ).toBe(text);
  });

  it("is, for JSONL, the line of a record that moved replaced by the record, the others byte for byte, blank lines kept", () => {
    const text = '{ "name": "a" }\n\n{"name":"b"  }\n{"name":"c"}\n';

    const after = textAfter(jsonl(text), [
      outcome(0, RecordChange.Unchanged),
      outcome(1, RecordChange.Rewritten, { name: "b", x: 1 }),
      outcome(2, RecordChange.Renamed, { name: "c2" }),
    ]);

    expect(after).toBe('{ "name": "a" }\n\n{"name":"b","x":1}\n{"name":"c2"}\n');
  });

  it("is, for JSONL, without the line of a record that was dropped, its blank neighbours kept", () => {
    const text = '{"name":"a"}\n\n{"name":"b"}\n{"name":"c"}\n';

    const after = textAfter(jsonl(text), [
      outcome(0, RecordChange.Unchanged),
      outcome(1, RecordChange.Dropped),
      outcome(2, RecordChange.Unchanged),
    ]);

    expect(after).toBe('{"name":"a"}\n\n{"name":"c"}\n');
  });

  it("keeps the line ends the file has: carriage returns throughout where it has any", () => {
    const crlf = '{"name":"a"}\r\n{"name":"b"}\r\n';
    const lf = '{"name":"a"}\n{"name":"b"}\n';

    expect(
      textAfter(jsonl(crlf), [
        outcome(0, RecordChange.Rewritten, { name: "a2" }),
        outcome(1, RecordChange.Unchanged),
      ]),
    ).toBe('{"name":"a2"}\r\n{"name":"b"}\r\n');
    expect(
      textAfter(jsonl(lf), [
        outcome(0, RecordChange.Rewritten, { name: "a2" }),
        outcome(1, RecordChange.Unchanged),
      ]),
    ).toBe('{"name":"a2"}\n{"name":"b"}\n');
  });

  it("takes a dropped record's line away whatever the outcome carries beside it", () => {
    const text = '{"name":"a"}\n{"name":"b"}\n';

    expect(
      textAfter(jsonl(text), [
        outcome(0, RecordChange.Unchanged),
        outcome(1, RecordChange.Dropped, { name: "still here?" }),
      ]),
    ).toBe('{"name":"a"}\n');
  });

  it("leaves the lines that no outcome stands for as they are: a migration that answered for fewer records", () => {
    const text = '{"name":"a"}\n{"name":"b"}\n{"name":"c"}\n';

    expect(textAfter(jsonl(text), [outcome(0, RecordChange.Rewritten, { name: "a2" })])).toBe(
      '{"name":"a2"}\n{"name":"b"}\n{"name":"c"}\n',
    );
  });

  it("ignores an outcome that has no line to stand for", () => {
    const text = '{"name":"a"}\n';

    expect(
      textAfter(jsonl(text), [
        outcome(0, RecordChange.Unchanged),
        outcome(5, RecordChange.Rewritten, { name: "x" }),
      ]),
    ).toBe(text);
  });
});

describe("the text written whole", () => {
  it("replaces the file by renaming a copy made beside it, so a reader never sees half of it, and leaves no copy behind", () => {
    const root = projectWith({ "a.jsonl": "old" });
    const file = join(root, "a.jsonl");

    writeWhole(file, "new text");

    expect(readFileSync(file, "utf8")).toBe("new text");
    expect(existsSync(`${file}.migrating`)).toBe(false);
  });

  it("makes the file where there was none", () => {
    const root = projectWith({});

    writeWhole(join(root, "fresh.jsonl"), "x");

    expect(readFileSync(join(root, "fresh.jsonl"), "utf8")).toBe("x");
  });
});
