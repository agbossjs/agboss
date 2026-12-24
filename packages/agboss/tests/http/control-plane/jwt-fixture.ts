import {
  createHmac,
  generateKeyPairSync,
  sign,
  constants,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import { createServer, IncomingMessage, type Server } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { VirtualClock } from "../../../src/testing/index.js";
import type { HttpAuthRequest } from "../../../src/http/http-auth.js";

/** An issuer for the control plane's tests: signing keys, a JWKS endpoint on loopback that counts its requests. */

export const ISSUER = "https://issuer.example.test/";
export const AUDIENCE = "agboss-control";

export interface Signer {
  readonly alg: string;
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

export function signerOf(alg: string, kid: string): Signer {
  const pair =
    alg.startsWith("RS") || alg.startsWith("PS")
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : alg === "ES256"
        ? generateKeyPairSync("ec", { namedCurve: "P-256" })
        : alg === "ES384"
          ? generateKeyPairSync("ec", { namedCurve: "P-384" })
          : generateKeyPairSync("ed25519");
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid, alg, use: "sig" };
  return { alg, kid, privateKey: pair.privateKey, jwk };
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const DIGESTS: Record<string, string | null> = {
  RS256: "sha256",
  RS384: "sha384",
  RS512: "sha512",
  PS256: "sha256",
  ES256: "sha256",
  ES384: "sha384",
  EdDSA: null,
};

/** A signed compact JWT; `header` and `claims` override the defaults. */
export function tokenOf(
  signer: Signer,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string {
  const head = encode({ alg: signer.alg, kid: signer.kid, typ: "JWT", ...header });
  const body = encode(claims);
  const data = Buffer.from(`${head}.${body}`);
  const digest = DIGESTS[signer.alg] ?? null;
  const options = signer.alg.startsWith("RS")
    ? { key: signer.privateKey, padding: constants.RSA_PKCS1_PADDING }
    : signer.alg.startsWith("PS")
      ? { key: signer.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }
      : { key: signer.privateKey, dsaEncoding: "ieee-p1363" as const };
  return `${head}.${body}.${sign(digest, data, options).toString("base64url")}`;
}

/** A token whose header names `alg` and whose signature is `signature` (HS256 with a key anyone knows, `none`). */
export function forgedToken(alg: string, claims: Record<string, unknown>, key = "x"): string {
  const head = encode({ alg, typ: "JWT" });
  const body = encode(claims);
  const tail =
    alg === "none" ? "" : createHmac("sha256", key).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${tail}`;
}

/** The claims of a valid token at `clock`'s now. */
export function validClaims(
  clock: VirtualClock,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(clock.now().getTime() / 1000);
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "sre-alice",
    exp: now + 600,
    nbf: now - 10,
    roles: ["admin"],
    tenants: "*",
    ...extra,
  };
}

/** A JWKS endpoint on loopback: `keys` is what it serves, `requests` what it was asked. */
export class JwksServer {
  keys: readonly object[] = [];
  requests = 0;
  status = 200;
  accept: string | undefined;
  body: string | undefined;
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(): Promise<JwksServer> {
    const holder: { self?: JwksServer } = {};
    const server = createServer((req, res) => {
      const self = holder.self;
      if (self === undefined) return;
      self.requests += 1;
      self.accept = req.headers.accept;
      res.writeHead(self.status, { "content-type": "application/json" });
      res.end(self.body ?? JSON.stringify({ keys: self.keys }));
    });
    holder.self = new JwksServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return holder.self;
  }

  get uri(): string {
    return `http://127.0.0.1:${String((this.#server.address() as AddressInfo).port)}/jwks.json`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }
}

/** An `HttpAuthRequest` with the given raw headers (`["Authorization", "Bearer x"]`, …). */
export function requestWith(...rawHeaders: string[]): HttpAuthRequest {
  const headers: Record<string, string> = {};
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const [name, value] = rawHeaders.slice(index, index + 2) as [string, string];
    headers[name.toLowerCase()] ??= value;
  }
  const http = new IncomingMessage(new Socket());
  http.headers = headers;
  http.rawHeaders = rawHeaders;
  return { http };
}

export const bearer = (token: string): HttpAuthRequest =>
  requestWith("Authorization", `Bearer ${token}`);
