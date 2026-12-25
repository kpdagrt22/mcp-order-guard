import { mkdtempSync, rmSync } from "node:fs";
import type * as http from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { FakeSwiggy } from "../fake/swiggy.ts";
import { GuardCode } from "../src/approvals.ts";
import { DEFAULTS, Guard, type Settings } from "../src/guard.ts";
import { obj, text, type Obj } from "../src/json.ts";
import { Ledger } from "../src/ledger.ts";
import { createServer } from "../src/server.ts";
import { Swiggy } from "../src/swiggy.ts";

export interface World {
  fake: FakeSwiggy;
  guard: Guard;
  ledger: Ledger;
  ledgerPath: string;
  base: string;
  code: string;
  clock: { offset: number };
  said: string[];
  server: http.Server;
  close: () => Promise<void>;
  mcp: (shop: string, method: string, params?: Obj, headers?: Record<string, string>) => Promise<Obj>;
  tool: (name: string, args?: Obj, shop?: string) => Promise<Obj>;
  fill: (quantity?: number, dish?: string) => Promise<Obj>;
  order: (extra?: Obj) => Promise<Obj>;
  post: (path: string, form: Record<string, string>, headers?: Record<string, string>) => Promise<{ status: number; body: string; location: string | null }>;
  page: () => Promise<string>;
  approve: (answer?: "yes" | "no") => Promise<{ status: number; body: string; location: string | null }>;
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

/** Starts a guard in front of a practice server, over real HTTP. */
export async function world(t: TestContext | undefined, settings: Partial<Settings> = {}, signedIn = true): Promise<World> {
  const fake = await new FakeSwiggy().listen();
  const folder = mkdtempSync(join(tmpdir(), "order-guard-"));
  const ledgerPath = join(folder, "ledger.jsonl");
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const said: string[] = [];
  const swiggy = new Swiggy(fake.url);
  if (signedIn) swiggy.signIn(fake.issueToken(), 3600);
  const ledger = new Ledger(ledgerPath, now);
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const guard = new Guard(swiggy, ledger, { ...DEFAULTS, waitMs: 0, settleMs: 5, page: base + "/", say: (line) => said.push(line), now, ...settings });
  const w = { fake, guard, ledger, ledgerPath, clock, said, base, code: "" } as World;
  const server = createServer(guard, new GuardCode((line) => (w.code ||= /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(line)?.[0] ?? "")));
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  w.server = server;
  w.close = async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await fake.close();
    ledger.close();
    rmSync(folder, { recursive: true, force: true });
  };
  t?.after(w.close);

  let id = 0;
  w.mcp = async (shop, method, params = {}, headers = {}) => {
    const res = await fetch(`${w.base}/${shop}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    return (await res.json()) as Obj;
  };
  w.tool = async (name, args = {}, shop = "food") => obj((await w.mcp(shop, "tools/call", { name, arguments: args }))["result"]);
  w.fill = (quantity = 1, dish = "501") => w.tool("update_food_cart", { restaurantId: "9001", addressId: "addr_home", cartItems: [{ menu_item_id: dish, quantity }] });
  w.order = (extra = {}) => w.tool("place_food_order", { addressId: "addr_home", paymentMethod: "Cash", ...extra });
  w.post = async (path, form, headers = {}) => {
    const res = await fetch(w.base + path, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(form) });
    return { status: res.status, body: await res.text(), location: res.headers.get("location") };
  };
  w.page = async () => (await fetch(w.base + "/")).text();
  w.approve = async (answer = "yes") => {
    const id = /name="id" value="([0-9a-f]+)"/.exec(await w.page())?.[1] ?? "none";
    return w.post("/approve", { id, code: w.code, answer });
  };
  return w;
}

export const status = (result: Obj): string => text(obj(obj(result["structuredContent"])["guard"])["reason"]) || text(obj(obj(result["structuredContent"])["guard"])["status"]);
export const says = (result: Obj): string => text(obj((result["content"] as Obj[] | undefined)?.[0])["text"]);
