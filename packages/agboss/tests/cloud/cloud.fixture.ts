import type { Clock } from "../../src/infrastructure/clock.js";
import { VirtualClock } from "../../src/testing/clock.js";

/** What a scripted fetch was asked. */
export interface Asked {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** How the request treats a redirect (`"error"`: it follows none). */
  readonly redirect: RequestInit["redirect"];
}

/** A handler answers one request; the scripted fetch tries them in order and uses the first that answers. */
export type Route = (asked: Asked) => Response | undefined;

/** A fetch answering by its routes (an unmatched request is a 404) and recording every request. */
/** What a request asks, as the routes read it. */
function askedOf(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Asked {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return {
    url,
    method: init?.method ?? "GET",
    headers: Object.fromEntries(new Headers(init?.headers).entries()),
    body: typeof init?.body === "string" ? init.body : "",
    redirect: init?.redirect,
  };
}

export function routed(...routes: readonly Route[]): { fetch: typeof fetch; asked: Asked[] } {
  const asked: Asked[] = [];
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const request = askedOf(input, init);
    asked.push(request);
    for (const route of routes) {
      const answer = route(request);
      if (answer !== undefined) return Promise.resolve(answer);
    }
    return Promise.resolve(new Response("not routed", { status: 404 }));
  };
  return { fetch: send, asked };
}

/** A route for `url` (a prefix) answering `reply` (a function: a fresh answer for each request). */
export const on =
  (method: string, url: string, reply: (asked: Asked) => Response): Route =>
  (asked) =>
    asked.method === method && asked.url.startsWith(url) ? reply(asked) : undefined;

export const isoIn = (clock: Clock, seconds: number): string =>
  new Date(clock.now().getTime() + seconds * 1000).toISOString();

/** An STS answer holding one set of credentials (`AssumeRoleWithWebIdentity` or `AssumeRole`). */
export const stsXml = (
  accessKeyId: string,
  expiration: string,
  root = "AssumeRoleWithWebIdentityResponse",
): string => {
  const result = root.replace("Response", "Result");
  return `<${root} xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><${result}><Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>secret/${accessKeyId}+x</SecretAccessKey><SessionToken>token&amp;${accessKeyId}</SessionToken><Expiration>${expiration}</Expiration></Credentials></${result}></${root}>`;
};

export const credentialsJson = (
  accessKeyId: string,
  expiration: string,
  token = "TOKEN",
): Record<string, string> => ({
  AccessKeyId: accessKeyId,
  SecretAccessKey: `secret/${accessKeyId}`,
  Token: token,
  Expiration: expiration,
});

export const newClock = (): VirtualClock => new VirtualClock();

/** A file system of named texts. */
export const files =
  (known: Readonly<Record<string, string>>) =>
  (path: string): Promise<string> =>
    path in known
      ? Promise.resolve(known[path] ?? "")
      : Promise.reject(new Error(`no such file: ${path}`));
