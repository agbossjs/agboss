import { createHmac } from "node:crypto";

/**
 * A deterministic stream of numbers for one surrogate (#885): block 0 is
 * `HMAC-SHA256(salt, "<tenantId>:<kind>:<maskedToken>")`, the next blocks the same HMAC of that text
 * and a counter. The same (salt, tenant, kind, token) is always the same stream; without the salt
 * nothing of it can be told, and the token is already masked.
 */
export interface SurrogateStream {
  /** An integer in `[0, bound)`. */
  readonly below: (bound: number) => number;
  /** An integer in `[low, high]`. */
  readonly between: (low: number, high: number) => number;
  readonly digit: () => number;
  readonly digits: (count: number) => string;
  readonly hex: (count: number) => string;
  readonly alphanumeric: (count: number) => string;
  readonly letters: (count: number) => string;
  readonly pick: <T>(list: readonly T[]) => T;
  /** Another stream of the same surrogate (a retry), still determined by the same inputs. */
  readonly attempt: (index: number) => SurrogateStream;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ALPHANUMERIC = `${LETTERS}${LETTERS.toLowerCase()}0123456789`;

/** The stream of `message` under `salt`. */
export function surrogateStreamOf(salt: string, message: string): SurrogateStream {
  let block = Buffer.alloc(0);
  let blocks = 0;
  let offset = 0;
  const nextBlock = (): void => {
    const text = blocks === 0 ? message : `${message}\u0000${String(blocks)}`;
    block = createHmac("sha256", salt).update(text).digest();
    blocks += 1;
    offset = 0;
  };
  const word = (): number => {
    if (offset + 4 > block.length) nextBlock();
    const value = block.readUInt32BE(offset);
    offset += 4;
    return value;
  };
  const below = (bound: number): number => {
    if (!Number.isSafeInteger(bound) || bound < 1) return 0;
    // two words for bounds past 2^32; the modulo bias is far below anything a surrogate needs
    return bound <= 0x1_0000_0000 ? word() % bound : (word() * 0x1_0000_0000 + word()) % bound;
  };
  const from = (alphabet: string, count: number): string =>
    Array.from({ length: count }, () => alphabet.charAt(below(alphabet.length))).join("");
  const stream: SurrogateStream = {
    below,
    between: (low, high) => low + below(high - low + 1),
    digit: () => below(10),
    digits: (count) => from("0123456789", count),
    hex: (count) => from("0123456789abcdef", count),
    alphanumeric: (count) => from(ALPHANUMERIC, count),
    letters: (count) => from(LETTERS, count),
    pick: (list) => list[below(list.length)] as (typeof list)[number],
    attempt: (index) => surrogateStreamOf(salt, `${message}\u0000attempt\u0000${String(index)}`),
  };
  return stream;
}
