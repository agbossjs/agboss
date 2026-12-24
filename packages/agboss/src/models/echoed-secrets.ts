/**
 * A provider's answer without the secrets its request carried (#1619): a server that echoes a bearer in its refusal would put it
 * in the model's error, a log and a trace. An error answer is scrubbed whole, its status text and its headers with it; an accepted
 * one only where it tells an error, for a model may write any word; a thrown error in its texts and its causes. A body is
 * rewritten as it is read — never read ahead, for it may never end — and what is held back is no more than the longest secret, so
 * one cut in two by its chunks is found too, inside another one or across one as well.
 *
 * A secret is found as it is, without its outer white space (what a header carries), escaped in JSON and percent-encoded in a URL or a
 * form. The limits: another transform of it — a part, a hash, a base64 the request did not send, `\\u` escapes JSON does not need —
 * is not; nor is one shorter than `SHORTEST_SECRET`; nor what Bedrock's binary stream frames, each with its checksum.
 */

/**
 * The shortest secret that is looked for: a shorter one is a word or a number (`none`, `1234`, a team's name) an answer holds by
 * itself, and replacing it would take the error's code away.
 */
const SHORTEST_SECRET = 8;
const SCRUBBED = "[key]";

/** Bytes as text, one character each: a secret is found whatever the body's encoding, and every other byte is kept. */
const LATIN = "latin1";
const asBytesText = (text: string): string => Buffer.from(text, "utf8").toString(LATIN);

/** `text` percent-encoded; one a URL cannot carry (half a surrogate pair) is in none. */
function percentEncoded(text: string): string[] {
  const form = new URLSearchParams([["", text]]).toString().slice(1);
  try {
    return [encodeURIComponent(text), form];
  } catch {
    return [form];
  }
}

/** `text` as an answer may spell it: as it is, escaped in JSON, percent-encoded with either case of its digits. */
function spellingsOf(text: string): string[] {
  const escaped = JSON.stringify(text).slice(1, -1);
  const encoded = percentEncoded(text);
  const lower = encoded.map((one) => one.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
  return [text, escaped, escaped.replaceAll("/", String.raw`\/`), ...encoded, ...lower];
}

/** Every spelling of every secret. A header carries it without its outer white space. */
function needlesOf(secrets: readonly string[]): string[] {
  const forms = secrets
    .filter((secret) => secret.trim().length >= SHORTEST_SECRET)
    .flatMap((secret) => [...spellingsOf(secret), ...spellingsOf(secret.trim())]);
  return [...new Set(forms)].map(asBytesText);
}

/** Where a secret stands in a text. */
interface Hit {
  readonly start: number;
  readonly end: number;
}

/** `hits` in their order, those that overlap as one: what two secrets share is of neither's rest. */
function merged(hits: readonly Hit[]): Hit[] {
  const apart: Hit[] = [];
  for (const hit of [...hits].sort((one, other) => one.start - other.start)) {
    const last = apart.at(-1);
    if (last !== undefined && hit.start < last.end)
      apart[apart.length - 1] = { start: last.start, end: Math.max(last.end, hit.end) };
    else apart.push(hit);
  }
  return apart;
}

/** Every place of `needle` in `text`, one that overlaps itself too. */
function placesOf(needle: string, text: string): Hit[] {
  const places: Hit[] = [];
  for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + 1))
    places.push({ start, end: start + needle.length });
  return merged(places);
}

/** Where the end of `text` that may be the start of a secret begins: the earliest place one not yet whole could start at. */
function openFrom(text: string, needles: readonly string[]): number {
  const held = needles.reduce((most, needle) => {
    for (let size = Math.min(needle.length - 1, text.length); size > most; size -= 1)
      if (text.endsWith(needle.slice(0, size))) return size;
    return most;
  }, 0);
  return text.length - held;
}

/** Whether what stands at the end of the text `seen` so far is an error's: always, or as an accepted answer tells it. */
interface ErrorWatch {
  readonly isError: boolean;
  see(text: string): void;
}

const ALWAYS: ErrorWatch = { isError: true, see: () => undefined };

/** How an accepted answer tells an error: the event's name, or an `error` that holds something. */
const TOLD_ERROR = /(?:^|\n)event:\s*error|"type"\s*:\s*"error"|"error"\s*:\s*[{"]/;
/** Longer than any spelling of the mark with sensible white space: what is kept to find one cut by its chunks. */
const MARK_WINDOW = 64;

/** Follows an accepted answer event by event: an error is told in one, and the next begins anew. */
function eventWatch(): ErrorWatch {
  let isError = false;
  let tail = "";
  return {
    get isError() {
      return isError;
    },
    see(text) {
      const seen = tail + text;
      const ends = [...seen.matchAll(/\r?\n\r?\n/g)].at(-1);
      const event = ends === undefined ? seen : seen.slice(ends.index + ends[0].length);
      if (ends !== undefined) isError = false;
      isError ||= TOLD_ERROR.test(event);
      tail = event.slice(-MARK_WINDOW);
    },
  };
}

/** Scrubs a text that comes in pieces. */
class Scrubber {
  readonly #needles: readonly string[];
  readonly #watch: ErrorWatch;
  /** The end of the text so far that may be the start of a secret, as it came. */
  #rest = "";
  /** How much of the start of `#rest` belongs to a secret that is replaced already. */
  #covered = 0;

  constructor(needles: readonly string[], watch: ErrorWatch) {
    this.#needles = needles;
    this.#watch = watch;
  }

  /** What `piece` lets out; at the end nothing follows what was held back. */
  next(piece: string, isEnd: boolean): string {
    const text = this.#rest + piece;
    const cut = isEnd ? text.length : openFrom(text, this.#needles);
    const found = this.#needles.flatMap((needle) => placesOf(needle, text));
    const hits = merged([{ start: 0, end: this.#covered }, ...found]);
    let clean = "";
    let at = 0;
    for (const { start, end } of hits.filter((hit) => hit.start < cut || hit.start === 0)) {
      clean += this.#plain(text.slice(at, start));
      // the one at the start of what was held back is replaced already
      if (start > 0 || this.#covered === 0) clean += this.#replaced(text.slice(start, end));
      at = end;
    }
    if (at < cut) clean += this.#plain(text.slice(at, cut));
    this.#covered = Math.max(0, at - cut);
    this.#rest = text.slice(cut);
    return clean;
  }

  #plain(text: string): string {
    this.#watch.see(text);
    return text;
  }

  #replaced(secret: string): string {
    if (secret === "") return "";
    return this.#watch.isError ? SCRUBBED : this.#plain(secret);
  }
}

const cleaned = (text: string, needles: readonly string[]): string =>
  new Scrubber(needles, ALWAYS).next(text, true);

function scrubbedBody(
  body: ReadableStream<Uint8Array>,
  needles: readonly string[],
  watch: ErrorWatch,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const scrubber = new Scrubber(needles, watch);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const read = await reader.read().catch((error: unknown) => {
            throw scrubbedError(error, needles);
          });
          const text = read.done ? "" : Buffer.from(read.value).toString(LATIN);
          const ready = scrubber.next(text, read.done);
          if (ready !== "") controller.enqueue(new Uint8Array(Buffer.from(ready, LATIN)));
          if (read.done) controller.close();
          if (read.done || ready !== "") return;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** The statuses a `Response` can be made with; a gateway may answer another (999). */
const isMadeWith = (status: number): boolean => status >= 200 && status <= 599;

/** `response` again with its body scrubbed: decoded already, and of another length perhaps. */
function rebuilt(
  response: Response,
  parts: Pick<Response, "body" | "statusText" | "headers">,
): Response {
  const { headers, body, statusText } = parts;
  headers.delete("content-length");
  headers.delete("content-encoding");
  const { status, url } = response;
  const made = new Response(body, {
    status: isMadeWith(status) ? status : 500,
    statusText,
    headers,
  });
  return Object.defineProperties(made, { status: { value: status }, url: { value: url } });
}

/** The error answer `response` with every one of `secrets` its body, its status text or its headers echo replaced; as it is when there is none to look for. */
export function withoutEchoed(response: Response, secrets: readonly string[]): Response {
  const needles = needlesOf(secrets);
  if (needles.length === 0) return response;
  const headers = new Headers();
  // one by one: two `set-cookie` stay two
  for (const [name, value] of response.headers) headers.append(name, cleaned(value, needles));
  return rebuilt(response, {
    body: response.body === null ? null : scrubbedBody(response.body, needles, ALWAYS),
    statusText: cleaned(response.statusText, needles),
    headers,
  });
}

/** Bedrock's stream: frames with a length and a checksum, which nothing may change. */
const FRAMED = /^application\/vnd\.amazon\.eventstream/i;

/** The accepted `response` with every one of `secrets` an error it tells — an event of its stream, an `error` of its JSON — echoes replaced; what the model wrote is as it wrote it. */
export function withoutEchoedErrors(response: Response, secrets: readonly string[]): Response {
  const needles = needlesOf(secrets);
  const { body, statusText, headers } = response;
  if (needles.length === 0 || body === null || FRAMED.test(headers.get("content-type") ?? ""))
    return response;
  return rebuilt(response, {
    body: scrubbedBody(body, needles, eventWatch()),
    statusText,
    headers: new Headers(headers),
  });
}

/** `error` with its texts scrubbed, and those of its cause and of the errors an `AggregateError` holds. */
function scrubbedError(
  error: unknown,
  needles: readonly string[],
  seen = new Set<unknown>(),
): unknown {
  if (typeof error === "string") return cleaned(error, needles);
  if (!(error instanceof Error || Array.isArray(error)) || seen.has(error)) return error;
  seen.add(error);
  for (const name of ["message", ...Object.getOwnPropertyNames(error)]) {
    const held: unknown = Reflect.get(error, name);
    const clean = scrubbedError(held, needles, seen);
    // its own, whoever's it was: a `DOMException` has its message from its class
    if (clean !== held)
      Reflect.defineProperty(error, name, { value: clean, configurable: true, writable: true });
  }
  return error;
}

/** `error`, thrown by a transport of one's own, with every one of `secrets` its texts and its causes quote replaced: the same error. */
export function errorWithoutEchoed(error: unknown, secrets: readonly string[]): unknown {
  const needles = needlesOf(secrets);
  return needles.length === 0 ? error : scrubbedError(error, needles);
}
