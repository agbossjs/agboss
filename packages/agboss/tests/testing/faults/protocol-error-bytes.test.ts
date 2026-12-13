import { describe, expect, it } from "vitest";
import {
  mysqlErrPacket,
  protocolErrorBytesOf,
} from "../../../src/testing/faults/cluster-options.js";

/**
 * #1017 — the bytes `DatabaseProxy.answerAfter` writes in place of a PostgreSQL COMMIT's answer: an
 * ErrorResponse as PgBouncer sends it when its server connection breaks (FATAL, 08P01).
 */
describe("#1017: protocolErrorBytesOf", () => {
  const nul = (text: string): number[] => [...Buffer.from(text, "utf8"), 0];

  it("PostgreSQL: an ErrorResponse with severity FATAL, SQLSTATE 08P01 and PgBouncer's message", () => {
    const fields = [
      ...nul("SFATAL"),
      ...nul("VFATAL"),
      ...nul("C08P01"),
      ...nul("Mserver conn crashed?"),
      0,
    ];
    const length = Buffer.alloc(4);
    length.writeInt32BE(fields.length + 4);

    for (const scheme of ["postgres", "postgresql"])
      expect([...(protocolErrorBytesOf(`${scheme}://u:p@127.0.0.1:5432/db`) ?? [])]).toEqual([
        0x45,
        ...length,
        ...fields,
      ]);
  });

  it("MySQL: an ERR packet, sequence id 1, errno 1158, SQLSTATE 08S01, byte for byte", () => {
    const message = "Got an error reading communication packets";
    const payload = [0xff, 0x86, 0x04, ...Buffer.from(`#08S01${message}`, "latin1")];

    expect([...(protocolErrorBytesOf("mysql://u:p@127.0.0.1:3306/db") ?? [])]).toEqual([
      payload.length,
      0,
      0,
      1,
      ...payload,
    ]);
  });

  it("a MySQL ERR packet builds the length over 255 and the errno over 255 little-endian", () => {
    const packet = mysqlErrPacket(7, 0x1234, "HY000", "x".repeat(300));

    expect([...packet.subarray(0, 4)]).toEqual([0x35, 0x01, 0x00, 7]);
    expect([...packet.subarray(4, 10)]).toEqual([0xff, 0x34, 0x12, 0x23, 0x48, 0x59]);
    expect(packet).toHaveLength(4 + 0x135);
  });

  it("another database, a file or text that is no URL: none", () => {
    for (const url of [
      "mongodb://127.0.0.1:27017/db",
      "mongodb+srv://example.com/db",
      "redis://127.0.0.1:6379",
      "file:///tmp/x.sqlite",
      "/tmp/x.sqlite",
    ])
      expect(protocolErrorBytesOf(url)).toBeUndefined();
  });
});
