import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { obj, parseJson, text, type Obj } from "./json.ts";
import { request, type Swiggy } from "./swiggy.ts";

const LIFETIME_MS = 10 * 60_000;
const SCOPE = "mcp:tools mcp:resources mcp:prompts";

const token = () => randomBytes(32).toString("base64url");

/**
 * Signs the person in on Swiggy's own page (OAuth 2.1 with PKCE). The phone
 * number and the one-time code go to Swiggy; the guard never sees them. The
 * agent never sees the sign-in token.
 */
export class SignIn {
  readonly #swiggy: Swiggy;
  readonly #redirect: string;
  #open: { state: string; verifier: string; client: string; tokenUrl: URL; expires: number } | undefined;

  constructor(swiggy: Swiggy, redirect: string) {
    this.#swiggy = swiggy;
    this.#redirect = redirect;
  }

  async #json(url: URL, body?: Obj): Promise<Obj> {
    const headers = { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) };
    const reply = await request(url, body ? "POST" : "GET", headers, body && JSON.stringify(body), 20_000);
    if (reply.status < 200 || reply.status > 299) throw new Error(`Swiggy's sign-in answered HTTP ${reply.status}.`);
    return obj(parseJson(reply.body));
  }

  /** Prepares a sign-in and returns the page on Swiggy's site that the person must visit. */
  async start(): Promise<string> {
    const base = this.#swiggy.base;
    const about = await this.#json(new URL("/.well-known/oauth-authorization-server", base));
    const [authorize, tokenUrl, register] = ["authorization_endpoint", "token_endpoint", "registration_endpoint"].map((key) => {
      const url = new URL(text(about[key]), base);
      if (url.origin !== base.origin) throw new Error("Swiggy's sign-in points to a different site, so the guard stopped.");
      return url;
    }) as [URL, URL, URL];
    const client = await this.#json(register, {
      client_name: "Order guard (local)",
      redirect_uris: [this.#redirect],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    });
    const open = { state: token(), verifier: token(), client: text(client["client_id"]), tokenUrl, expires: Date.now() + LIFETIME_MS };
    this.#open = open;
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: open.client,
      redirect_uri: this.#redirect,
      code_challenge: createHash("sha256").update(open.verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: open.state,
      scope: SCOPE,
    }).toString();
    return authorize.href;
  }

  /** Finishes the sign-in that this guard started. Any other answer is refused. */
  async finish(state: string, code: string): Promise<boolean> {
    const open = this.#open;
    const same = open && Buffer.byteLength(state) === Buffer.byteLength(open.state) && timingSafeEqual(Buffer.from(state), Buffer.from(open.state));
    if (!same || !code || Date.now() > open.expires) return false;
    this.#open = undefined;
    const reply = await this.#json(open.tokenUrl, {
      grant_type: "authorization_code",
      code,
      code_verifier: open.verifier,
      redirect_uri: this.#redirect,
      client_id: open.client,
    });
    const accessToken = text(reply["access_token"]);
    if (!accessToken) return false;
    this.#swiggy.signIn(accessToken, Number(reply["expires_in"]) || 3600);
    return true;
  }
}
