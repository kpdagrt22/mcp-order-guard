import * as http from "node:http";
import type { GuardCode } from "./approvals.ts";
import type { Guard } from "./guard.ts";
import { isObj, list, obj, parseJson, type Obj } from "./json.ts";
import { showMoney } from "./money.ts";
import { mainPage, messagePage, pageHeaders } from "./page.ts";
import { hidePhones } from "./privacy.ts";
import { SHOPS, type Shop } from "./shops.ts";
import { SignIn } from "./signin.ts";
import { SwiggyError } from "./swiggy.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const isLocal = (address: string) => URL.canParse(address) && LOCAL.has(new URL(address).hostname);

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "The request is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The guard's web server: one MCP address per shop for the agent, one page for the person. */
export function createServer(guard: Guard, code: GuardCode): http.Server {
  const page = new URL(guard.settings.page);
  const signIn = new SignIn(guard.swiggy, new URL("/callback", page).href);
  const htmlHeaders = pageHeaders(guard.swiggy.base.origin);
  const sendPage = (res: http.ServerResponse, status: number, body: string) => res.writeHead(status, htmlHeaders).end(body);

  async function person(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method === "GET") {
      if (url.pathname === "/") return void sendPage(res, 200, mainPage(guard, DONE[url.searchParams.get("done") ?? ""]));
      if (url.pathname !== "/callback") throw new HttpError(404, "Not found.");
      const done = await signIn.finish(url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? "").catch(() => false);
      return void sendPage(
        res,
        done ? 200 : 400,
        done ? messagePage("Signed in", "The guard can now talk to Swiggy. You can connect your agent.") : messagePage("Not signed in", "Swiggy did not confirm this sign-in. Please start again."),
      );
    }
    if (req.method !== "POST") throw new HttpError(405, "Not allowed.");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`) throw new HttpError(403, "This form was sent from another site.");
    const form = new URLSearchParams(await readBody(req));
    const back = (done: string) => void res.writeHead(303, { location: `/?done=${done}` }).end();

    const id = form.get("id") ?? "";
    const yes = form.get("answer") === "yes";
    // Saying no to an order, or to a question that is gone, is always safe. Saying no to a payment frees budget, so that needs the code.
    const open = guard.approvals.waiting().find((approval) => approval.id === id);
    const harmless = url.pathname === "/approve" && !yes && !open?.payment;
    if (!harmless && !code.check(form.get("code") ?? "")) return void sendPage(res, 403, mainPage(guard, "That code is not right. Nothing was changed."));

    if (url.pathname === "/approve") {
      const approval = guard.decide(id, yes);
      if (!approval) return void sendPage(res, 409, mainPage(guard, "That question is no longer open. The cart may have changed, or the time was up. Nothing was approved."));
      if (!approval.payment || !yes) return back(yes ? "approved" : "declined");
      const { asked, link } = approval.payment;
      return void sendPage(
        res,
        200,
        link
          ? messagePage(`Pay ${showMoney(asked!)}`, "This page is shown once. Check the amount in your UPI app before you enter your PIN.", { href: link, label: "Open the payment page" })
          : messagePage("No link to show", "Swiggy gave no payment page that the guard can check. Pay for this order in the Swiggy app."),
      );
    }
    if (url.pathname === "/settle") {
      if (!guard.settle(form.get("order") ?? "", form.get("placed") === "yes")) throw new HttpError(409, "That order is already settled.");
      return back("settled");
    }
    if (url.pathname === "/signin") {
      const target = await signIn.start().catch((error: Error) => {
        throw new HttpError(502, `Signing in to Swiggy did not start. ${error.message}`);
      });
      return void res.writeHead(303, { location: target }).end();
    }
    throw new HttpError(404, "Not found.");
  }

  async function agent(req: http.IncomingMessage, res: http.ServerResponse, shop: Shop): Promise<void> {
    // Swiggy's servers keep no session and send no stream, so POST is all there is.
    if (req.method !== "POST") throw new HttpError(405, "Not allowed.");
    // A web page cannot send this type to another address without asking first.
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send application/json.");
    if (req.headers.origin !== undefined && !isLocal(req.headers.origin)) throw new HttpError(403, "This request came from a web page.");

    let message: unknown;
    try {
      message = parseJson(await readBody(req));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "This is not JSON.");
    }
    if (!isObj(message) || message["jsonrpc"] !== "2.0" || typeof message["method"] !== "string") throw new HttpError(400, "Send one JSON-RPC 2.0 message.");
    const { id, method } = message;
    if (id === undefined || id === null) {
      if (!method.startsWith("notifications/")) throw new HttpError(400, "This call needs an id.");
      return void res.writeHead(202).end();
    }
    const send = (body: Obj) => void res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));

    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    const params = obj(message["params"]);
    const header = req.headers["mcp-protocol-version"];
    const protocol = typeof header === "string" && /^\d{4}-\d{2}-\d{2}$/.test(header) ? header : undefined;
    try {
      if (method === "ping") return send({ result: {} });
      // Everything is written out again from the parsed message, so Swiggy always reads what the guard checked.
      if (method === "tools/call") {
        const args = params["arguments"] ?? {};
        if (typeof params["name"] !== "string" || !isObj(args)) return send({ error: { code: -32602, message: "tools/call needs a name and an object with arguments." } });
        return send({ result: await guard.call(shop, params["name"], args, gone.signal, protocol) });
      }
      if (method === "initialize") return send({ result: introduce(await guard.swiggy.rpc(shop.path, method, params), guard) });
      if (method === "tools/list") return send({ result: allowedTools(await guard.swiggy.rpc(shop.path, method, params, protocol ? { protocol } : {}), shop, guard) });
      return send({ error: { code: -32601, message: "The order guard does not support this method." } });
    } catch (error) {
      if (!(error instanceof SwiggyError)) throw error;
      const help = error.kind === "signed_out" ? ` Open ${guard.settings.page}, sign in, and connect again.` : "";
      return send({ error: { code: error.kind === "signed_out" ? -32001 : -32603, message: hidePhones(error.message) + help } });
    }
  }

  return http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const shop = SHOPS.find((candidate) => path === "/" + candidate.path);
    const handle = async () => {
      if (!URL.canParse("http://localhost" + req.url)) throw new HttpError(400, "This address cannot be read.");
      const url = new URL("http://localhost" + req.url);
      // A foreign host name here means that a web page is trying to reach this computer.
      if (!isLocal(`http://${req.headers.host}`)) throw new HttpError(403, "Use http://localhost.");
      await (shop ? agent(req, res, shop) : person(req, res, url));
    };
    handle().catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) guard.settings.say(`Error: ${(error as Error).message}`);
      if (res.headersSent) return void res.destroy();
      const message = error instanceof HttpError ? error.message : "The guard had a problem and did nothing. See its terminal.";
      if (shop) res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }));
      else sendPage(res, status, messagePage("That did not work", message));
    });
  });
}

const DONE: Record<string, string> = {
  approved: "Approved. The guard sends this order when the agent asks for it. If the agent stopped waiting, tell it that you approved.",
  declined: "You said no. Nothing is ordered.",
  settled: "Thank you. That is written down.",
};

/** Tools only. Swiggy's cards would be a second place to order from, next to the approval page. */
const introduce = (result: Obj, guard: Guard): Obj => ({
  protocolVersion: result["protocolVersion"],
  serverInfo: result["serverInfo"],
  capabilities: { tools: {} },
  instructions: [
    result["instructions"],
    `An order guard sits in front of Swiggy. Orders are limited to ${showMoney(guard.settings.perOrder)} each. The person approves every order at ${guard.settings.page}; you cannot approve it for them.`,
  ]
    .filter(Boolean)
    .join("\n\n"),
});

const allowedTools = (result: Obj, shop: Shop, guard: Guard): Obj => ({
  ...(result["nextCursor"] === undefined ? {} : { nextCursor: result["nextCursor"] }),
  tools: list(result["tools"])
    .filter((tool) => shop.tools.has(String(tool["name"])))
    .map(({ name, title, description, inputSchema, annotations }): Obj => ({ name, title, description, inputSchema, annotations }))
    .map((tool) =>
      tool["name"] === shop.orderTool
        ? { ...tool, description: `${String(tool["description"] ?? "")}\n\nORDER GUARD: this call waits until the person approves the exact cart at ${guard.settings.page}. Tell them to look there. Always pass paymentMethod.` }
        : tool,
    ),
});
