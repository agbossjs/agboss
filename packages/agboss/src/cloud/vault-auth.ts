import type { Clock } from "../infrastructure/clock.js";
import { isRecord } from "../models/calls/event-stream.js";
import type { Milliseconds } from "../units/index.js";
import type { AwsCredentialSource } from "./aws-credentials.js";
import { signAwsRequest } from "./aws-sigv4.js";
import { RefreshingCache, type Fresh } from "./refreshing-cache.js";
import { ownStoreError, secretRequest, withCredential } from "./secret-request.js";

/**
 * The client token of a Vault login (#1619): obtained once for every reader, kept until its lease nears its end,
 * renewed with `renew-self` while Vault allows it and by a new login when it does not, dropped when Vault refuses it.
 * A lease of 0 is a token that never ends (a root or an unbound one). Nothing a login sends or answers is ever quoted.
 */

const WHAT = "Vault";
const NO_TOKEN = `${WHAT} answered no client token`;
const STS = { host: "sts.amazonaws.com", region: "us-east-1" } as const;
const STS_BODY = "Action=GetCallerIdentity&Version=2011-06-15";
const STS_CONTENT_TYPE = "application/x-www-form-urlencoded; charset=utf-8";

/** How a client logs in. */
export type VaultLogin =
  | { readonly kind: "token"; readonly token: string }
  | {
      readonly kind: "kubernetes";
      readonly mount: string;
      readonly role: string;
      readonly jwt: () => Promise<string>;
    }
  | {
      readonly kind: "aws-iam";
      readonly mount: string;
      readonly role: string;
      readonly serverId?: string | undefined;
      readonly keys: Pick<AwsCredentialSource, "credentials">;
    };

export interface VaultClientOptions {
  readonly address: URL;
  readonly namespace?: string | undefined;
  readonly login: VaultLogin;
  readonly fetch: typeof fetch;
  readonly clock: Clock;
  readonly timeout: Milliseconds;
  /** Aborted when the application closes: a login in flight ends. */
  readonly signal?: AbortSignal | undefined;
}

interface Granted {
  readonly token: string;
  readonly isRenewable: boolean;
}

export class VaultClient {
  readonly #options: VaultClientOptions;
  readonly #cache: RefreshingCache<string>;
  readonly #signal: AbortSignal;
  #granted: Granted | undefined;

  constructor(options: VaultClientOptions) {
    this.#options = options;
    this.#signal = options.signal ?? new AbortController().signal;
    this.#cache = new RefreshingCache(() => this.#exchange(), options.clock);
  }

  /** The headers of a request to Vault: its client token, and its namespace. */
  async headers(): Promise<Record<string, string>> {
    const { namespace } = this.#options;
    const token = await this.#cache.get();
    return {
      "x-vault-token": token,
      ...(namespace === undefined ? {} : { "x-vault-namespace": namespace }),
    };
  }

  /** Vault refused `token`: it is not used again, and the next request logs in. */
  rejected(token: string): void {
    this.#cache.rejected((held) => held === token);
    if (this.#granted?.token === token) this.#granted = undefined;
  }

  /** One post to Vault, its answer's JSON. */
  async #post(
    path: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const { clock, timeout, namespace } = this.#options;
    const text = await secretRequest({
      fetch: this.#options.fetch,
      clock,
      signal: this.#signal,
      timeout,
      what: WHAT,
      url: new URL(path, this.#options.address).href,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(namespace === undefined ? {} : { "x-vault-namespace": namespace }),
          ...headers,
        },
        body,
      },
    });
    try {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) ? parsed : {};
    } catch {
      // no cause: the parser's message quotes the text
      return {};
    }
  }

  /** A renewal while the token can be renewed, else a login. */
  async #exchange(): Promise<Fresh<string>> {
    const { login } = this.#options;
    // a static token is the cache's one value: it is never renewed or replaced
    if (login.kind === "token") return { value: login.token, lifetimeMs: Number.POSITIVE_INFINITY };
    const held = this.#granted;
    if (held?.isRenewable === true) {
      const renewed = await this.#renewed(held.token).catch(() => undefined);
      if (renewed !== undefined) return renewed;
    }
    this.#granted = undefined;
    return this.#granting(await this.#body(login));
  }

  async #renewed(token: string): Promise<Fresh<string> | undefined> {
    return this.#granting(
      await this.#post("/v1/auth/token/renew-self", "{}", { "x-vault-token": token }),
      token,
    );
  }

  /** The token and lease an answer holds; none that can be used is a refusal that says nothing of the answer. */
  #granting(answer: Record<string, unknown>, known?: string): Fresh<string> {
    const auth = isRecord(answer.auth) ? answer.auth : {};
    const token = known ?? auth.client_token;
    const lease = auth.lease_duration;
    if (typeof token !== "string" || token === "" || typeof lease !== "number" || !(lease >= 0))
      throw ownStoreError({ message: NO_TOKEN });
    this.#granted = { token, isRenewable: auth.renewable === true && lease > 0 };
    return { value: token, lifetimeMs: lease === 0 ? Number.POSITIVE_INFINITY : lease * 1000 };
  }

  /** What a login of this kind posts, and where. */
  async #body(login: Exclude<VaultLogin, { kind: "token" }>): Promise<Record<string, unknown>> {
    const payload =
      login.kind === "kubernetes"
        ? { role: login.role, jwt: (await login.jwt()).trim() }
        : await this.#identity(login);
    return this.#post(`/v1/auth/${login.mount}/login`, JSON.stringify(payload), {});
  }

  /** The proof of an AWS identity Vault replays against STS: a signed `GetCallerIdentity`. */
  async #identity(
    login: Extract<VaultLogin, { kind: "aws-iam" }>,
  ): Promise<Record<string, unknown>> {
    const base: Record<string, string> = {
      "content-type": STS_CONTENT_TYPE,
      ...(login.serverId === undefined ? {} : { "x-vault-aws-iam-server-id": login.serverId }),
    };
    const signed = signAwsRequest(
      {
        method: "POST",
        host: STS.host,
        // Stryker disable next-line StringLiteral: canonicalPathOf normalizes empty path and "/" identically to "/"
        path: "/",
        headers: base,
        body: STS_BODY,
        service: "sts",
        region: STS.region,
        now: this.#options.clock.now(),
        contentSha256Header: false,
      },
      await withCredential(WHAT, this.#signal, () => login.keys.credentials()),
    );
    const named: Record<string, string> = {
      "Content-Type": STS_CONTENT_TYPE,
      ...(login.serverId === undefined ? {} : { "X-Vault-AWS-IAM-Server-ID": login.serverId }),
      "X-Amz-Date":
        signed["x-amz-date"] ??
        // Stryker disable next-line StringLiteral: SigV4 signer always emits x-amz-date
        "",
      ...(signed["x-amz-security-token"] === undefined
        ? {}
        : { "X-Amz-Security-Token": signed["x-amz-security-token"] }),
      // Stryker disable next-line StringLiteral: signAwsRequest always sets authorization (Record<string, string> narrowing)
      Authorization: signed.authorization ?? "",
    };
    const base64 = (text: string): string => Buffer.from(text).toString("base64");
    return {
      role: login.role,
      iam_http_request_method: "POST",
      iam_request_url: base64(`https://${STS.host}/`),
      iam_request_body: base64(STS_BODY),
      iam_request_headers: base64(
        JSON.stringify(
          Object.fromEntries(Object.entries(named).map(([key, value]) => [key, [value]])),
        ),
      ),
    };
  }
}
