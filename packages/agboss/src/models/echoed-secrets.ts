/**
 * A provider's error answer without the secrets its request carried (#1619): a server that echoes a bearer in its refusal would
 * put it in the model's error, a log and a trace. The body is rewritten as it is read — never read ahead, for an error's body may
 * never end — and what is held back is no more than the longest secret, so one cut in two by its chunks is found too.
 */

/** The shortest secret that is scrubbed: a flag like `1` would eat the text. */
const SHORTEST_SECRET = 4;
const SCRUBBED = "[key]";

/** Bytes as text, one character each: a secret is found whatever the body's encoding, and every other byte is kept. */
const LATIN = "latin1";
const asBytesText = (text: string): string => Buffer.from(text, "utf8").toString(LATIN);

/** Each secret as it is and as JSON escapes it, the longest first: one may be a part of another. */
function needlesOf(secrets: readonly string[]): string[] {
  const forms = secrets.flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return [secret, escaped, escaped.replaceAll("/", String.raw`\/`)];
  });
  return [...new Set(forms)]
    .filter((form) => form.length >= SHORTEST_SECRET)
    .map(asBytesText)
    .sort((one, other) => other.length - one.length);
}

/** `text` scrubbed, and the end of it that may be the start of a secret held back. */
function scrubbed(text: string, needles: readonly string[]): { clean: string; rest: string } {
  const clean = needles.reduce((kept, needle) => kept.replaceAll(needle, SCRUBBED), text);
  const heldBack = needles.reduce((most, needle) => {
    for (let size = Math.min(needle.length - 1, clean.length); size > most; size -= 1)
      if (clean.endsWith(needle.slice(0, size))) return size;
    return most;
  }, 0);
  const cut = clean.length - heldBack;
  return { clean: clean.slice(0, cut), rest: clean.slice(cut) };
}

function scrubbedBody(
  body: ReadableStream<Uint8Array>,
  needles: readonly string[],
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let rest = "";
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const read = await reader.read();
          const text = rest + (read.done ? "" : Buffer.from(read.value).toString(LATIN));
          const { clean, rest: held } = scrubbed(text, needles);
          // at the end nothing follows what was held back
          const ready = read.done ? clean + held : clean;
          rest = held;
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

/** `response` with every one of `secrets` its body echoes replaced; as it is when there is none to look for. */
export function withoutEchoed(response: Response, secrets: readonly string[]): Response {
  const needles = needlesOf(secrets);
  if (response.body === null || needles.length === 0) return response;
  const headers = new Headers(response.headers);
  // the body is decoded already, and its length may change
  headers.delete("content-length");
  headers.delete("content-encoding");
  const { status, statusText } = response;
  return new Response(scrubbedBody(response.body, needles), { status, statusText, headers });
}
