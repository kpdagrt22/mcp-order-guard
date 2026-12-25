import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { isObj, list, obj, parseJson, text, type Obj } from "./json.ts";
import { withoutLinks } from "./links.ts";

export type FailureKind = "signed_out" | "forbidden" | "rate_limited" | "rejected" | "unclear";

/** A call that did not give a normal result. */
export class SwiggyError extends Error {
  readonly kind: FailureKind;
  /** Stopped at the door, before any work was done. After any other failure the call may still have worked. */
  readonly turnedAway: boolean;
  constructor(kind: FailureKind, message: string, turnedAway = false) {
    super(message);
    this.kind = kind;
    this.turnedAway = turnedAway;
  }
}

export interface Reply {
  status: number;
  type: string;
  retryAfter: string | undefined;
  body: string;
}

const MAX_REPLY_BYTES = 8 * 1024 * 1024;

/**
 * One HTTP request on its own connection. node:http never repeats a request and
 * never follows a redirect, so an order cannot be sent twice below this line and
 * the sign-in token cannot be carried to another address.
 */
export function request(url: URL, method: string, headers: Record<string, string>, body: string | undefined, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(url, { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REPLY_BYTES) req.destroy(new Error("the reply is too large"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("the connection closed in the middle of the reply")));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          type: (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase(),
          retryAfter: res.headers["retry-after"],
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    const timer = setTimeout(() => req.destroy(new Error(`no reply after ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
    req.on("error", reject);
    req.on("close", () => clearTimeout(timer));
    req.end(body);
  });
}

/** Talks to one Swiggy MCP address. The sign-in token lives here, in memory only. */
export class Swiggy {
  readonly base: URL;
  #token = "";
  #expires = 0;

  constructor(base: URL) {
    this.base = base;
  }

  signIn(token: string, seconds: number): void {
    this.#token = token;
    this.#expires = Date.now() + seconds * 1000;
  }

  signedIn(): boolean {
    return this.#token !== "" && Date.now() < this.#expires;
  }

  /** Sends one JSON-RPC request and returns its result. It never retries. */
  async rpc(path: string, method: string, params: Obj, options: { timeoutMs?: number; protocol?: string } = {}): Promise<Obj> {
    if (!this.signedIn()) throw new SwiggyError("signed_out", "Nobody is signed in to Swiggy.", true);
    const id = randomUUID();
    let reply: Reply;
    try {
      reply = await request(
        new URL("/" + path, this.base),
        "POST",
        {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${this.#token}`,
          "mcp-protocol-version": options.protocol ?? "2025-06-18",
        },
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        options.timeoutMs ?? 30_000,
      );
    } catch (error) {
      throw new SwiggyError("unclear", `Swiggy could not be reached or did not finish its answer: ${(error as Error).message}.`);
    }
    return this.#read(reply, id);
  }

  #read(reply: Reply, id: string): Obj {
    let message: Obj = {};
    try {
      message = obj(parseJson(reply.body));
    } catch {
      // Handled below: an answer that is not JSON is never a result.
    }
    const error = isObj(message["error"]) ? message["error"] : undefined;
    const code = error?.["code"];
    const detail = withoutLinks(text(error?.["message"]));

    // First, because a server that failed may have done the work, whatever its error code says.
    if (reply.status >= 500) throw new SwiggyError("unclear", `Swiggy answered HTTP ${reply.status}.`);
    // Only the HTTP status shows that a call was turned away. Other programs use the same error codes for
    // timeouts and lost connections, so with HTTP 200 a code explains the problem and proves nothing.
    if (reply.status === 401 || (code === -32001 && !/time|closed/i.test(detail))) {
      this.#token = "";
      throw new SwiggyError("signed_out", "Swiggy no longer accepts this sign-in.", reply.status === 401);
    }
    if (reply.status === 403 || code === -32003) {
      throw new SwiggyError(
        "forbidden",
        reply.type === "text/html"
          ? "Swiggy answered HTTP 403 with a web page. Clients running on a person's own computer have been refused like this since 24 December 2026: https://github.com/Swiggy/swiggy-mcp-server-manifest/issues/172"
          : `Swiggy refused this call. ${detail}`.trim(),
        reply.status === 403,
      );
    }
    if (reply.status === 429 || code === -32000) {
      const wait = reply.retryAfter ? `Wait ${reply.retryAfter} seconds before the next call.` : "Swiggy did not say how long to wait. Wait at least one minute.";
      throw new SwiggyError("rate_limited", `Swiggy is limiting calls. ${wait}`, reply.status === 429);
    }
    // 408 and 409 say that the work, or an earlier call, may still be going on.
    if (reply.status >= 400 && reply.status !== 408 && reply.status !== 409) {
      throw new SwiggyError("rejected", `Swiggy rejected this call (HTTP ${reply.status}). ${detail}`.trim());
    }
    if (reply.status !== 200) throw new SwiggyError("unclear", `Swiggy answered HTTP ${reply.status}.`);
    if (message["id"] !== id) throw new SwiggyError("unclear", "Swiggy's answer does not belong to this call.");
    if (error) {
      const invalid = typeof code === "number" && code >= -32602 && code <= -32600;
      throw new SwiggyError(invalid ? "rejected" : "unclear", `Swiggy reported an error: ${detail || "no details"}.`);
    }
    if (!isObj(message["result"])) throw new SwiggyError("unclear", "Swiggy's answer has no result.");
    return message["result"];
  }
}

/**
 * Reads a tool result the way Swiggy's documentation describes it: data from
 * structuredContent, or else from the JSON text in the first content block.
 */
export function readTool(result: Obj): { data: Obj; error?: string } {
  const structured = obj(result["structuredContent"]);
  const block = list(result["content"]).find((item) => item["type"] === "text");
  const prose = text(block?.["text"]);
  let envelope: Obj = {};
  try {
    envelope = obj(parseJson(prose));
  } catch {
    // A summary in prose. Only machine-readable data is used.
  }
  const failed = (part: Obj) => part["success"] === false;
  if (result["isError"] === true || failed(structured) || failed(envelope)) {
    const error = structured["error"] ?? envelope["error"];
    return { data: {}, error: text(obj(error)["message"]) || text(error) || prose || "The call failed." };
  }
  if (Object.keys(structured).length > 0) return { data: structured };
  const { success: _success, message: _message, data, ...beside } = envelope;
  return { data: { ...beside, ...obj(data) } };
}
