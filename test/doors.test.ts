import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";
import { list, obj } from "../src/json.ts";
import { says, status, world } from "./helpers.ts";

const raw = (base: string, path: string, options: http.RequestOptions, body = "") =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(new URL(path, base), options, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk)).on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject).end(body);
  });

test("the agent sees only allowed tools and is told about the approval", async (t) => {
  const w = await world(t);
  const tools = list(obj((await w.mcp("food", "tools/list"))["result"])["tools"]);
  const names = tools.map((tool) => tool["name"]);
  assert.ok(names.includes("get_food_cart"));
  assert.ok(!names.includes("delete_address") && !names.includes("create_address"));
  assert.match(String(tools.find((tool) => tool["name"] === "place_food_order")!["description"]), /ORDER GUARD/);
  assert.match(String(obj((await w.mcp("food", "initialize", { protocolVersion: "2025-06-18" }))["result"])["instructions"]), /cannot approve it for them/);
});

test("tools that are not listed are refused, whatever their spelling", async (t) => {
  const w = await world(t);
  for (const name of ["delete_address", "create_address", "book_table", "place_food_order ", "Place_Food_Order", "checkout", "constructor", "__proto__", ""]) {
    assert.equal(status(await w.tool(name)), "tool_not_allowed", name);
  }
  assert.equal(w.fake.calls.length, 0);
});

test("a message with two readings reaches Swiggy only as the guard read it", async (t) => {
  const w = await world(t);
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"place_food_order","name":"get_addresses","arguments":{}}}';
  await raw(w.base, "/food", { method: "POST", headers: { "content-type": "application/json" } }, body);
  assert.deepEqual(w.fake.calls.map((call) => call.tool), ["get_addresses"]);
});

test("odd messages are refused", async (t) => {
  const w = await world(t);
  const json = { "content-type": "application/json" };
  const call = '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"flush_food_cart"}}';
  for (const [what, headers, body, expected] of [
    ["no id", json, call, 400],
    ["a batch", json, `[${call}]`, 400],
    ["not JSON", json, "{", 400],
    ["too large", json, " ".repeat(1024 * 1024 + 1), 413],
    ["a web form", { "content-type": "text/plain" }, call, 415],
    ["another site", { ...json, origin: "https://evil.example" }, call, 403],
    ["a foreign host name", { ...json, host: "evil.example" }, call, 403],
  ] as const) {
    assert.equal((await raw(w.base, "/food", { method: "POST", headers }, body)).status, expected, what);
  }
  assert.equal((await raw(w.base, "/food", { method: "GET" })).status, 405);
  assert.equal(w.fake.calls.length, 0);
  assert.equal(obj((await w.mcp("food", "logging/setLevel"))["error"])["code"], -32601);
});

test("an approval needs the code, from the guard's own page", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  const id = /name="id" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
  assert.equal((await w.post("/approve", { id, answer: "yes" })).status, 403);
  assert.equal((await w.post("/approve", { id, answer: "yes", code: "12345" })).status, 403);
  assert.equal((await w.post("/approve", { id, answer: "yes", code: w.code }, { origin: "https://evil.example" })).status, 403);
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("the code never appears in anything the agent can read", async (t) => {
  const w = await world(t);
  await w.fill();
  const seen = JSON.stringify([await w.order(), await w.mcp("food", "tools/list"), await w.mcp("food", "initialize")]) + (await w.page()) + w.said.join();
  assert.ok(!seen.includes(w.code));
});

test("the page escapes text from the agent and from menus", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order({ noteToRestaurant: `<script>alert(1)</script>"'` });
  const page = await w.page();
  assert.doesNotMatch(page, /<script/);
  assert.match(page, /&#60;script&#62;/);
  const { headers } = await fetch(w.base);
  assert.match(headers.get("content-security-policy")!, /default-src 'none'.*frame-ancestors 'none'/);
});

test("phone numbers do not reach the agent", async (t) => {
  const w = await world(t);
  const result = await w.tool("get_addresses");
  assert.match(says(result), /Practice Apartments/);
  assert.doesNotMatch(JSON.stringify(result), /9000000001/);
});

test("Swiggy's known refusals are explained", async (t) => {
  const w = await world(t);
  w.fake.fault = "html_403";
  assert.match(says(await w.tool("get_addresses")), /issues\/172/);
  w.fake.fault = "rate_limited";
  assert.match(says(await w.tool("get_addresses")), /Wait 30 seconds/);
});

test("sign-in: the person starts it, a stolen or repeated answer does nothing", async (t) => {
  const w = await world(t, {}, false);
  assert.equal(obj((await w.mcp("food", "initialize"))["error"])["code"], -32001);
  assert.match(says(await w.tool("get_addresses")), /sign in/);
  assert.match(await w.page(), /Sign in to Swiggy/);
  assert.equal((await w.post("/signin", { code: "nope" })).status, 403);

  const start = await w.post("/signin", { code: w.code });
  assert.equal(start.status, 303);
  const authorize = new URL(start.location!);
  assert.equal(authorize.origin, w.fake.url.origin);
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  const back = /href="([^"]+)"/.exec(await (await fetch(authorize)).text())![1]!.replaceAll("&amp;", "&");

  const forged = new URL(back);
  forged.searchParams.set("state", "x".repeat(43));
  assert.equal((await fetch(forged)).status, 400);
  assert.equal(w.guard.swiggy.signedIn(), false);
  assert.equal((await fetch(back)).status, 200);
  assert.equal(w.guard.swiggy.signedIn(), true);
  assert.equal((await fetch(back)).status, 400);
  assert.equal((await w.tool("get_addresses"))["isError"], undefined);
});

test("an ended sign-in is noticed", async (t) => {
  const w = await world(t);
  w.guard.swiggy.signIn("old", 3600);
  assert.equal(status(await w.tool("get_addresses")), "signed_out");
  assert.match(await w.page(), /Sign in to Swiggy/);
});
