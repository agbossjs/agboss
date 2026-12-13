import { describe, expect, it } from "vitest";
import { commitBytesOf } from "../../../src/testing/faults/cluster-options.js";

/** #1594 — the bytes of a MySQL COM_QUERY COMMIT, as `mysql2` writes it: length (3, LE), sequence 0, 0x03, text. */
const comQuery = (sql: string, sequence = 0): string => {
  const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(sql, "utf8")]);
  const header = Buffer.from([payload.length & 0xff, (payload.length >> 8) & 0xff, 0, sequence]);
  return Buffer.concat([header, payload]).toString("latin1");
};

describe("#1594: commitBytesOf on a MySQL URL", () => {
  const commit = commitBytesOf("mysql://u:p@127.0.0.1:3306/db") as RegExp;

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
      expect(commit.test(comQuery(sql)), sql).toBe(true);
  });

  it("recognises it after another packet in the same chunk", () => {
    expect(commit.test(comQuery("SELECT 1") + comQuery("COMMIT"))).toBe(true);
  });

  it("does not take other statements, other commands or a COMMIT inside a text", () => {
    for (const sql of [
      "SELECT 1",
      "COMMITTED",
      "BEGIN",
      "INSERT INTO t VALUES ('COMMIT')",
      "ROLLBACK",
    ])
      expect(commit.test(comQuery(sql)), sql).toBe(false);
    // 0x16 COM_STMT_PREPARE of the same text is not a COM_QUERY
    expect(commit.test(comQuery("COMMIT").replace("\x03", "\x16"))).toBe(false);
    // a COMMIT in the middle of a row's bytes, with no command byte before it
    expect(commit.test("charge:COMMIT")).toBe(false);
  });

  it("does not take a statement that is the middle of a packet sequence (sequence id other than 0)", () => {
    expect(commit.test(comQuery("COMMIT", 3))).toBe(false);
  });
});
