/**
 * CRC-32C (Castagnoli), the checksum Google Secret Manager sends with a payload (`dataCrc32c`): the reflected
 * polynomial 0x82F63B78, init and final xor all ones.
 */
const TABLE: readonly number[] = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1;
  return value >>> 0;
});

export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  // the table has an entry for each of the 256 values of a byte
  for (const byte of bytes) crc = (TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
