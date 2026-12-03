import { isIbanValid, isIsraeliIdValid, isLuhnValid } from "../detectors/validators.js";
import type { KeptPart } from "./kept.js";
import type { SurrogateStream } from "./stream.js";

/**
 * One synthetic value per kind of personal data (#885): in the format of the kind and passing the
 * check the detectors make of it (Luhn, mod 97, the issuance rules) — never a real person's. Made
 * of a stream alone; a partial mask's visible part (`kept`) stays where the format allows.
 */
export type KindSurrogate = (stream: SurrogateStream, kept?: KeptPart) => string;

const FIRST_NAMES = [
  "Alex",
  "Avery",
  "Blake",
  "Casey",
  "Dana",
  "Drew",
  "Eden",
  "Emery",
  "Finley",
  "Harper",
  "Jamie",
  "Jordan",
  "Kai",
  "Logan",
  "Morgan",
  "Noa",
  "Parker",
  "Quinn",
  "Reese",
  "Riley",
  "Robin",
  "Sam",
  "Sasha",
  "Taylor",
] as const;
const LAST_NAMES = [
  "Example",
  "Sample",
  "Testwell",
  "Placeholder",
  "Specimen",
  "Fictional",
  "Mockridge",
  "Dummyfield",
  "Samplestone",
  "Exemplar",
  "Faux",
  "Pretend",
  "Stubbs",
  "Notreal",
  "Fakeman",
  "Synthia",
] as const;
const STREETS = ["Example", "Sample", "Test", "Placeholder", "Specimen", "Fictional"] as const;
const STREET_KINDS = ["Street", "Avenue", "Road", "Lane", "Way"] as const;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const pad = (value: number, length: number): string => String(value).padStart(length, "0");

/** Replaces the tail of `text` with `tail` (the whole text when it is shorter). */
const withTail = (text: string, tail: string): string =>
  tail.length >= text.length ? tail : `${text.slice(0, text.length - tail.length)}${tail}`;

/** `count` digits, the first digits `first` and the last `last` (as many as fit); the digits between are the stream's. */
function digitsOf(stream: SurrogateStream, count: number, first = "", last = ""): string {
  const fixedFirst = first.slice(0, count);
  const fixedLast = last.slice(0, Math.max(0, count - fixedFirst.length));
  return `${fixedFirst}${stream.digits(count - fixedFirst.length - fixedLast.length)}${fixedLast}`;
}

const NO_KEPT: KeptPart = { first: "", last: "" };

/** The text when it is digits only, else nothing. */
const digitsOnly = (text: string): string => (/^\d+$/.test(text) ? text : "");

/** `body` with the digit at `solved` changed (at most nine steps) until `isValid` holds; `body` when none does. */
function solvedDigits(body: string, solved: number, isValid: (digits: string) => boolean): string {
  for (let step = 0; step < 10; step += 1) {
    const candidate = `${body.slice(0, solved)}${String((Number(body[solved]) + step) % 10)}${body.slice(solved + 1)}`;
    if (isValid(candidate)) return candidate;
  }
  return body;
}

/**
 * `count` digits that pass `isValid`, the visible part kept: the digit just before the visible tail
 * (the check digit itself when none is kept) is the one that is solved for. A visible part with no
 * digit to spare is dropped (the format wins over the mask).
 */
function checkedDigits(
  stream: SurrogateStream,
  count: number,
  isValid: (digits: string) => boolean,
  kept: KeptPart | undefined,
  defaultFirst = "",
): string {
  const part = kept ?? NO_KEPT;
  const first = digitsOnly(part.first);
  const last = digitsOnly(part.last);
  const hasRoom = first.length + last.length < count;
  const prefix = hasRoom && first !== "" ? first : defaultFirst;
  const suffix = hasRoom ? last : "";
  const body = digitsOf(stream, count, prefix, suffix);
  return solvedDigits(body, count - suffix.length - 1, isValid);
}

/** A card: 16 digits, Luhn, in the 4000 00 test range of the card networks. */
const card: KindSurrogate = (stream, kept) =>
  checkedDigits(stream, 16, isLuhnValid, kept, "400000");

/** An Israeli ID: nine digits, the check digit solved. */
const israeliId: KindSurrogate = (stream, kept) => checkedDigits(stream, 9, isIsraeliIdValid, kept);

/** The country a mask kept (`DE••••`), else Germany. */
const ibanCountryOf = (first: string): string =>
  /^[A-Z]{2}/.test(first) ? first.slice(0, 2) : "DE";

/** The tail of the account a mask kept (up to 14 characters). */
const ibanTailOf = (last: string): string => (/^[A-Z0-9]+$/.test(last) ? last.slice(0, 14) : "");

/** An IBAN: DE, the check digits of mod 97, 18 digits of bank and account. */
const iban: KindSurrogate = (stream, kept) => {
  const part = kept ?? NO_KEPT;
  const country = ibanCountryOf(part.first);
  const bban = withTail(stream.digits(18), ibanTailOf(part.last));
  for (let check = 2; check <= 98; check += 1) {
    const candidate = `${country}${pad(check, 2)}${bban}`;
    if (isIbanValid(candidate)) return candidate;
  }
  return `${country}00${bban}`;
};

/** An E.164 number on the fictional 212-555-01xx range of the North American plan; a mask's visible part kept. */
const phone: KindSurrogate = (stream, kept) => {
  const part = kept ?? NO_KEPT;
  const first = /^\+\d+$/.test(part.first) ? part.first : "";
  const last = digitsOnly(part.last);
  if (first === "" && last === "") return `+1212555${pad(stream.between(100, 199), 4)}`;
  const head = first === "" ? "+1" : first;
  return `${head}${stream.digits(Math.max(1, 12 - head.length - last.length))}${last}`;
};

/** An address at the reserved `example.invalid`, or at the domain a mask kept. */
const email: KindSurrogate = (stream, kept) => {
  const part = kept ?? NO_KEPT;
  return part.domain !== undefined && part.first !== ""
    ? `${part.first}${stream.hex(5)}@${part.domain}`
    : `user-${stream.hex(6)}@example.invalid`;
};

const ssn: KindSurrogate = (stream) =>
  `${pad(stream.between(1, 665), 3)}-${pad(stream.between(1, 99), 2)}-${pad(stream.between(1, 9999), 4)}`;

const ITIN_GROUPS = [50, 51, 52, 60, 65, 70, 75, 80, 88, 90, 92, 94, 99] as const;
const itin: KindSurrogate = (stream) =>
  `9${stream.digits(2)}-${String(stream.pick(ITIN_GROUPS))}-${pad(stream.between(1, 9999), 4)}`;

const NINO_FIRST = "ACEGHJKLMNPRSTWXYZ";
const NINO_SECOND = "ABCEGHJKLMNPRSTWXYZ";
const NINO_INVALID = new Set(["BG", "GB", "KN", "NK", "NT", "TN", "ZZ"]);
const nino: KindSurrogate = (stream) => {
  const prefix = `${NINO_FIRST.charAt(stream.below(NINO_FIRST.length))}${NINO_SECOND.charAt(stream.below(NINO_SECOND.length))}`;
  const safe = NINO_INVALID.has(prefix) ? "AB" : prefix;
  return `${safe}${stream.digits(6)}${"ABCD".charAt(stream.below(4))}`;
};

const EIN_PREFIXES = [
  10, 11, 12, 13, 14, 15, 16, 20, 21, 22, 23, 24, 25, 26, 27, 30, 31, 32, 33, 34,
] as const;
const ein: KindSurrogate = (stream) => `${String(stream.pick(EIN_PREFIXES))}-${stream.digits(7)}`;

const TEST_NETS = ["192.0.2", "198.51.100", "203.0.113"] as const;
const ipAddress: KindSurrogate = (stream) =>
  `${stream.pick(TEST_NETS)}.${String(stream.between(1, 254))}`;

const macAddress: KindSurrogate = (stream) =>
  `02:${Array.from({ length: 5 }, () => stream.hex(2)).join(":")}`;

const geo: KindSurrogate = (stream) =>
  `${String(stream.between(-80, 80))}.${stream.digits(5)}, ${String(stream.between(-170, 170))}.${stream.digits(5)}`;

const base64url = (text: string): string => Buffer.from(text).toString("base64url");

const jwt: KindSurrogate = (stream) =>
  `${base64url('{"alg":"none"}')}.${base64url(`{"sub":"surrogate-${stream.hex(8)}"}`)}.${stream.alphanumeric(22)}`;

const privateKey: KindSurrogate = (stream) => {
  const line = (): string =>
    Array.from({ length: 64 }, () => BASE64.charAt(stream.below(BASE64.length))).join("");
  return `-----BEGIN PRIVATE KEY-----\n${line()}\n${line()}\n-----END PRIVATE KEY-----`;
};

/** The surrogate of each kind, by the kind's id. */
export const KIND_SURROGATES: Readonly<Record<string, KindSurrogate>> = {
  email,
  phone,
  "street-address": (stream) =>
    `${String(stream.between(1, 999))} ${stream.pick(STREETS)} ${stream.pick(STREET_KINDS)}`,
  "postal-code": (stream) => stream.digits(5),
  "person-name": (stream) => `${stream.pick(FIRST_NAMES)} ${stream.pick(LAST_NAMES)}`,
  "date-of-birth": (stream) =>
    `${String(stream.between(1950, 2005))}-${pad(stream.between(1, 12), 2)}-${pad(stream.between(1, 28), 2)}`,
  "us-ssn": ssn,
  "us-itin": itin,
  "uk-nino": nino,
  "israeli-id": israeliId,
  "passport-number": (stream) => `${stream.letters(1)}${stream.digits(8)}`,
  "driver-license": (stream) => `${stream.letters(1)}${stream.digits(7)}`,
  "national-id": (stream) => stream.digits(10),
  "card-number": card,
  iban,
  "swift-bic": (stream) => `${stream.letters(4)}DE${stream.alphanumeric(2).toUpperCase()}`,
  "bank-account": (stream) => stream.digits(10),
  "us-ein": ein,
  "ip-address": ipAddress,
  "mac-address": macAddress,
  "geo-coordinates": geo,
  "api-key": (stream) => `sk-${stream.alphanumeric(32)}`,
  jwt,
  "private-key": privateKey,
  password: (stream) => `Surr-${stream.alphanumeric(14)}`,
};
