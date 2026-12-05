/**
 * #885 — every kind's surrogate is in the format of the kind and passes the check the detectors make
 * of it (Luhn, mod 97, the issuance rules): found as that kind, whole, by the format detectors.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../../src/pii/detectors/find.js";
import {
  isGeoValid,
  isIbanValid,
  isIpv4Valid,
  isIsraeliIdValid,
  isLuhnValid,
  isSwiftBicValid,
  isUkNinoValid,
  isUsEinValid,
  isUsItinValid,
  isUsSsnValid,
} from "../../../src/pii/detectors/validators.js";
import { PiiKind } from "../../../src/pii/kinds.js";
import { KIND_SURROGATES } from "../../../src/pii/surrogate/kind-surrogates.js";
import { keptPartOf } from "../../../src/pii/surrogate/kept.js";
import { surrogateStreamOf } from "../../../src/pii/surrogate/stream.js";

const streamArb = fc
  .tuple(
    fc.string({ minLength: 1 }),
    fc.string({ minLength: 1 }),
    fc.string({
      unit: fc.constantFrom(
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
      ),
      minLength: 6,
    }),
  )
  .map(([salt, tenant, hash]) => surrogateStreamOf(salt, `${tenant}:k:<k:${hash}>`));

const generate = (
  id: string,
  stream: ReturnType<typeof surrogateStreamOf>,
  masked?: string,
): string => {
  const make = KIND_SURROGATES[id];
  if (make === undefined) throw new Error(`no surrogate for ${id}`);
  return make(stream, masked === undefined ? undefined : keptPartOf(masked));
};

/** The kinds a format detector finds: the surrogate is found as that kind and nothing else, whole. */
const DETECTED = [
  PiiKind.Email,
  PiiKind.UsSsn,
  PiiKind.UsItin,
  PiiKind.UkNino,
  PiiKind.IsraeliId,
  PiiKind.CardNumber,
  PiiKind.Iban,
  PiiKind.SwiftBic,
  PiiKind.UsEin,
  PiiKind.IpAddress,
  PiiKind.MacAddress,
  PiiKind.GeoCoordinates,
  PiiKind.Phone,
  PiiKind.ApiKey,
  PiiKind.Jwt,
  PiiKind.PrivateKey,
  PiiKind.Password,
] as const;

describe("#885: surrogates of the kinds", () => {
  it("every kind of personal data has one", () => {
    expect(Object.keys(KIND_SURROGATES).sort()).toEqual(
      [...Object.values(PiiKind).filter((kind) => typeof kind !== "function")]
        .map((kind) => kind.id)
        .sort(),
    );
  });

  it.each(DETECTED)("$id: the format detector finds the whole surrogate as that kind", (kind) => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        const value = generate(kind.id, stream);
        // a password is found by its label: its value is what the detector marks
        const text = kind === PiiKind.Password ? `password: ${value}` : value;
        const from = text.length - value.length;
        const ranges = findFormatRanges(text, new Set([kind]));
        expect(ranges.some((range) => range.start === from && range.end === text.length)).toBe(
          true,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("the checks: Luhn, mod 97, the issuance rules", () => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        const at = (id: string): string => generate(id, stream.attempt(id.length));
        expect(isLuhnValid(at("card-number"))).toBe(true);
        expect(at("card-number")).toHaveLength(16);
        expect(isIbanValid(at("iban"))).toBe(true);
        expect(isIsraeliIdValid(at("israeli-id"))).toBe(true);
        expect(isUsSsnValid(at("us-ssn"))).toBe(true);
        expect(isUsItinValid(at("us-itin"))).toBe(true);
        expect(isUkNinoValid(at("uk-nino"))).toBe(true);
        expect(isUsEinValid(at("us-ein"))).toBe(true);
        expect(isIpv4Valid(at("ip-address"))).toBe(true);
        expect(isGeoValid(at("geo-coordinates"))).toBe(true);
        expect(isSwiftBicValid(at("swift-bic"))).toBe(true);
        expect(at("phone")).toMatch(/^\+[1-9]\d{1,14}$/);
      }),
      { numRuns: 500 },
    );
  });

  it("an address is on the reserved example.invalid; a phone on the fictional 555-01xx range", () => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        expect(generate("email", stream)).toMatch(/^user-[0-9a-f]{6}@example\.invalid$/);
        expect(generate("phone", stream)).toMatch(/^\+1212555\d{4}$/);
      }),
      { numRuns: 100 },
    );
  });

  it("a partial mask's visible part stays: the last four of a card, with Luhn still holding", () => {
    fc.assert(
      fc.property(streamArb, fc.stringMatching(/^\d{4}$/), (stream, tail) => {
        const card = generate("card-number", stream, `•••• ${tail}`);
        expect(card).toHaveLength(16);
        expect(card.endsWith(tail)).toBe(true);
        expect(isLuhnValid(card)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("keepFirst and keepLast on an Israeli ID and an IBAN keep the part and the check", () => {
    fc.assert(
      fc.property(streamArb, fc.stringMatching(/^\d{3}$/), (stream, tail) => {
        const id = generate("israeli-id", stream, `12•••• ${tail}`);
        const iban = generate("iban", stream, `DE•••• ${tail}`);
        expect(isIsraeliIdValid(id) && id.endsWith(tail) && id.startsWith("12")).toBe(true);
        expect(isIbanValid(iban) && iban.endsWith(tail) && iban.startsWith("DE")).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("an address that kept its domain keeps it, and the first letter of its local part", () => {
    const stream = surrogateStreamOf("salt", "t:email:d•••@acme.com");
    const address = generate("email", stream, "d•••@acme.com");
    expect(address).toMatch(/^d[0-9a-f]{5}@acme\.com$/);
  });

  it("a visible part with no room is dropped: the format wins", () => {
    const stream = surrogateStreamOf("salt", "t:card-number:x");
    const card = generate("card-number", stream, "1234567890123456•••• 1234");
    expect(isLuhnValid(card)).toBe(true);
    expect(card).toHaveLength(16);
  });

  it("one input, one surrogate; another salt, tenant or token, another", () => {
    const of = (salt: string, tenant: string, token: string): string =>
      generate("person-name", surrogateStreamOf(salt, `${tenant}:person-name:${token}`));
    expect(of("s", "t", "<person-name:aaaaaa>")).toBe(of("s", "t", "<person-name:aaaaaa>"));
    const many = new Set(
      Array.from({ length: 40 }, (_, index) =>
        generate("card-number", surrogateStreamOf("s", `t:card-number:${String(index)}`)),
      ),
    );
    expect(many.size).toBe(40);
    expect(generate("card-number", surrogateStreamOf("s", "t:card-number:x"))).not.toBe(
      generate("card-number", surrogateStreamOf("s2", "t:card-number:x")),
    );
    expect(generate("card-number", surrogateStreamOf("s", "t:card-number:x"))).not.toBe(
      generate("card-number", surrogateStreamOf("s", "t2:card-number:x")),
    );
  });
});
