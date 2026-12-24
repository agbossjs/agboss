// #1400 — a bucket that answers as other S3-compatible servers do, for the tests of what an erasure may trust: XML
// entities by their numbers (Go's encoder writes them), pages of any size, versioning said on every DELETE, on the ones
// that hid an object, or never. No signature is checked (`fake-s3.ts` does that).
import { urlOf } from "./s3-world.js";
import { S3_BUCKET } from "./fake-s3.js";

export enum Versioning {
  Off = "off",
  /** Every DELETE says that it put a marker. */
  SaidAlways = "said-always",
  /** Only a DELETE that hid an object says so. */
  SaidOnHidden = "said-on-hidden",
}

const escaped = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/'/g, "&#39;")
    .replace(/"/g, "&#34;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&#x3E;");

const MOST_REQUESTS = 20_000;

interface Held {
  readonly body: Uint8Array;
  /** Which request wrote it, counted from 1. */
  readonly landedAt: number;
}

export class PlainBucket {
  readonly objects = new Map<string, Held>();
  /** The bytes a DELETE only hid. */
  readonly versions: string[] = [];
  /** `METHOD key` of every request, a listing as `LIST prefix`. */
  readonly log: string[] = [];

  constructor(
    private readonly options: {
      readonly pageSize?: number;
      readonly versioning?: Versioning;
    } = {},
  ) {}

  /** A client that asks without end fails its test, it does not hang it. */
  readonly fetcher: typeof fetch = (input, init) =>
    this.log.length > MOST_REQUESTS
      ? Promise.reject(new Error("the bucket was asked without end"))
      : Promise.resolve(this.apply(init?.method ?? "GET", urlOf(input), init));

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  /** How many objects hold `text`. */
  holding(text: string): number {
    return [...this.objects.values()].filter((one) =>
      Buffer.from(one.body).toString("utf8").includes(text),
    ).length;
  }

  apply(method: string, url: URL, init: RequestInit = {}): Response {
    const key = decodeURIComponent(url.pathname).slice(`/${S3_BUCKET}/`.length);
    const isListing = url.searchParams.get("list-type") === "2";
    this.log.push(isListing ? `LIST ${url.searchParams.get("prefix") ?? ""}` : `${method} ${key}`);
    if (isListing) return this.#listed(url);
    if (method === "PUT") return this.#put(key, init);
    if (method === "DELETE") return this.#deleted(key);
    return this.#read(key, new Headers(init.headers).get("range"));
  }

  #read(key: string, range: string | null): Response {
    const found = this.objects.get(key);
    if (found === undefined) return new Response("", { status: 404 });
    const last = /^bytes=0-(\d+)$/.exec(range ?? "")?.[1];
    // as S3 answers a range of an object that has no byte
    if (last !== undefined && found.body.byteLength === 0) return new Response("", { status: 416 });
    return last === undefined
      ? new Response(Buffer.from(found.body), { status: 200 })
      : new Response(Buffer.from(found.body.subarray(0, Number(last) + 1)), { status: 206 });
  }

  #put(key: string, init: RequestInit): Response {
    if (this.objects.has(key)) return new Response("", { status: 412 });
    const body = init.body instanceof Uint8Array ? init.body : new Uint8Array();
    this.objects.set(key, { body: new Uint8Array(body), landedAt: this.log.length });
    return new Response("", { status: 200 });
  }

  #deleted(key: string): Response {
    const { versioning = Versioning.Off } = this.options;
    const found = this.objects.get(key);
    this.objects.delete(key);
    if (versioning !== Versioning.Off && found !== undefined)
      this.versions.push(Buffer.from(found.body).toString("utf8"));
    const isSaid =
      versioning === Versioning.SaidAlways ||
      (versioning === Versioning.SaidOnHidden && found !== undefined);
    return new Response(null, {
      status: 204,
      headers: isSaid ? { "x-amz-delete-marker": "true" } : {},
    });
  }

  #listed(url: URL): Response {
    const prefix = url.searchParams.get("prefix") ?? "";
    const after = url.searchParams.get("continuation-token") ?? "";
    const keys = this.keys().filter((key) => key.startsWith(prefix) && key > after);
    const page = keys.slice(0, this.options.pageSize ?? 1000);
    const isMore = keys.length > page.length;
    const next = isMore
      ? `<NextContinuationToken>${escaped(page.at(-1) ?? "")}</NextContinuationToken>`
      : "";
    const contents = page.map((key) => `<Contents><Key>${escaped(key)}</Key></Contents>`).join("");
    return new Response(
      `<?xml version="1.0"?><ListBucketResult><KeyCount>${String(page.length)}</KeyCount><IsTruncated>${String(isMore)}</IsTruncated>${contents}${next}</ListBucketResult>`,
      { status: 200 },
    );
  }
}
