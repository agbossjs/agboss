import { describe, expect, it } from "vitest";
import { commitBytesOf } from "../../../src/testing/faults/cluster-options.js";

/** The bytes after COM_QUERY's 0x03 when the session speaks CLIENT_QUERY_ATTRIBUTES and the query has none (#1597). */
const NO_ATTRIBUTES = Buffer.from([0x00, 0x01]);

/**
 * #1594 — the bytes of a MySQL COM_QUERY, as `mysql2` writes it: length (3, LE), sequence 0, 0x03, then `prefix`
 * (#1597: `0x00 0x01` to MySQL 8.0.23+, nothing to an older server), then the text.
 */
const comQuery = (sql: string, sequence = 0, prefix: Buffer = Buffer.alloc(0)): string => {
  const payload = Buffer.concat([Buffer.from([0x03]), prefix, Buffer.from(sql, "utf8")]);
  const header = Buffer.from([payload.length & 0xff, (payload.length >> 8) & 0xff, 0, sequence]);
  return Buffer.concat([header, payload]).toString("latin1");
};

const FORMS = [
  { form: "plain (no query attributes)", prefix: Buffer.alloc(0) },
  { form: "with the empty query-attributes prefix 0x00 0x01 (#1597)", prefix: NO_ATTRIBUTES },
];

describe("#1594, #1597: commitBytesOf on a MySQL URL", () => {
  const commit = commitBytesOf("mysql://u:p@127.0.0.1:3306/db") as RegExp;

  it("is the same matcher for mysql2:// addresses", () => {
    expect(commitBytesOf("mysql2://u:p@127.0.0.1:3306/db")).toBe(commit);
  });

  describe.each(FORMS)("a COM_QUERY $form", ({ prefix }) => {
    const packet = (sql: string, sequence = 0): string => comQuery(sql, sequence, prefix);

    it("recognises a COM_QUERY of COMMIT in any case, with blanks or a semicolon", () => {
      for (const sql of [
        "COMMIT",
        "commit",
        "Commit",
        " COMMIT",
        "COMMIT;",
        "COMMIT AND CHAIN",
        "\tcommit ",
      ])
        expect(commit.test(packet(sql)), sql).toBe(true);
    });

    it("recognises it after another packet in the same chunk", () => {
      expect(commit.test(packet("SELECT 1") + packet("COMMIT"))).toBe(true);
    });

    it("does not take other statements, other commands or a COMMIT inside a text", () => {
      for (const sql of [
        "SELECT 1",
        "COMMITTED",
        "BEGIN",
        "INSERT INTO t VALUES ('COMMIT')",
        "SELECT 'COMMIT'",
        "ROLLBACK",
        "XA COMMIT 'x'",
      ])
        expect(commit.test(packet(sql)), sql).toBe(false);
      // 0x16 COM_STMT_PREPARE of the same text is not a COM_QUERY
      expect(commit.test(packet("COMMIT").replace("\x03", "\x16"))).toBe(false);
    });

    it("does not take a statement that is the middle of a packet sequence (sequence id other than 0)", () => {
      expect(commit.test(packet("COMMIT", 3))).toBe(false);
    });
  });

  it("does not take a COMMIT in the middle of a row's bytes, with no command byte before it", () => {
    expect(commit.test("charge:COMMIT")).toBe(false);
    expect(commit.test(`charge:\x00\x01COMMIT`)).toBe(false);
  });

  it("takes exactly the empty attributes' prefix: no other count, no partial or doubled prefix", () => {
    for (const prefix of [
      [0x00], // parameter_count only
      [0x01], // parameter_set_count only
      [0x00, 0x00], // a parameter set count of 0
      [0x01, 0x01], // one attribute: its null bitmap, types and values come before the text
      [0x00, 0x02],
      [0x00, 0x01, 0x00, 0x01], // the prefix twice
      [0x20, 0x00, 0x01], // a blank before the prefix
    ])
      expect(commit.test(comQuery("COMMIT", 0, Buffer.from(prefix))), String(prefix)).toBe(false);
  });
});
