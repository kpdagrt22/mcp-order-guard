import assert from "node:assert/strict";
import * as http from "node:http";
import { test, type TestContext } from "node:test";
import { obj, type Obj } from "../src/json.ts";
import { Ledger } from "../src/ledger.ts";
import { SwiggyError } from "../src/swiggy.ts";
import { says, status, world, type World } from "./helpers.ts";

/* Every test here is a way around the guard that worked once, found in a review. */

const UPI = { paymentMethod: "UPI" };
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const approved = async (t: TestContext, extra: Obj = {}, settings = {}): Promise<World> => {
  const w = await world(t, settings);
  await w.fill();
  await w.order(extra);
  await w.approve();
  return w;
};
const sentOrder = (w: World) => w.fake.calls.find((call) => call.tool === "place_food_order")!.args;
const withheld = async (t: TestContext) => {
  const w = await approved(t, UPI);
  w.fake.fault = "higher_upi";
  const result = obj((await w.order(UPI))["structuredContent"]) as Record<string, string>;
  return { w, result };
};

test("what is sent is what was shown, not what the agent wrote", async (t) => {
  const w = await approved(t, { paymentMethod: "cod", noteToRestaurant: "No\u200Bonions\n" });
  assert.match(await w.page(), /You approved/);
  await w.order({ paymentMethod: "COD", noteToRestaurant: "No onions" }); // reads the same, so it is the same
  assert.deepEqual(sentOrder(w), { addressId: "addr_home", paymentMethod: "Cash", noteToRestaurant: "No onions" });
});

test("a note cannot carry a tail that nobody saw", async (t) => {
  const w = await approved(t, { noteToRestaurant: "a".repeat(300) });
  const longer = await w.order({ noteToRestaurant: "a".repeat(300) + " and ten more biryanis" });
  assert.equal(status(longer), "bad_argument");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("the spelling of UPI cannot turn it into another payment", async (t) => {
  const w = await approved(t, UPI);
  await w.order({ paymentMethod: "upi" });
  assert.equal(sentOrder(w)["paymentMethod"], "UPI");
  assert.equal(w.fake.orders["food"]![0]!.status, "PENDING_PAYMENT");
});

test("an app and a QR code together are refused, and odd app names too", async (t) => {
  const w = await world(t);
  await w.fill();
  assert.equal(status(await w.order({ ...UPI, intentApp: "gpay://upi/", generateUPIQR: true })), "bad_argument");
  assert.equal(status(await w.order({ ...UPI, intentApp: "gpay (you already paid)" })), "bad_argument");
  assert.equal(status(await w.order({ ...UPI, intentApp: "gpay://upi/" })), "approval_needed");
});

for (const code of [-32000, -32001, -32003, -32602]) {
  test(`HTTP 504 stays unclear, also with error code ${code}`, async (t) => {
    const w = await approved(t);
    w.guard.swiggy.rpc = ((rpc) => async (path, method, params, options) => {
      if (params["name"] === "get_food_orders" && w.fake.count("place_food_order") > 0) throw new SwiggyError("unclear", "down");
      return rpc(path, method, params, options);
    })(w.guard.swiggy.rpc.bind(w.guard.swiggy)) as typeof w.guard.swiggy.rpc;
    w.fake.tamper = (tool, reply) => {
      if (tool === "place_food_order") Object.assign(reply, { status: 504, body: { jsonrpc: "2.0", id: null, error: { code, message: "x" } } });
    };
    assert.equal(status(await w.order()), "unclear");
    assert.equal(w.ledger.spentToday(), 22400);
    assert.equal(status(await w.order()), "earlier_order_unclear");
  });
}

for (const message of ["Internal server error", "Something went wrong", "Service temporarily unavailable", "Payment is still processing", "Hmm"]) {
  test(`an error that is not a clear no stays unclear: ${message}`, async (t) => {
    const w = await approved(t);
    w.fake.tamper = (tool, reply) => {
      if (tool !== "place_food_order") return;
      w.fake.orders["food"]!.length = 0; // the list does not show it yet
      reply.body["result"] = { isError: true, structuredContent: { success: false, error: { message } } };
    };
    assert.equal(status(await w.order()), "unclear");
    assert.equal(w.ledger.spentToday(), 22400);
  });
}

test("a clear no is believed only after a look at the order list", async (t) => {
  const w = await approved(t);
  w.fake.tamper = (tool, reply) => {
    if (tool === "place_food_order") reply.body["result"] = { isError: true, structuredContent: { success: false, error: { message: "Item is out of stock" } } };
  };
  assert.equal(status(await w.order()), "placed_answer_lost"); // the order exists all the same
  assert.equal(w.ledger.spentToday(), 22400);
});

const shapes: Record<string, (data: Obj) => Obj> = {
  "another status word": (data) => ({ ...data, status: "PAYMENT_PENDING" }),
  "no status": ({ status: _status, normalizedStatus: _normalized, ...data }) => data,
  "inside a list of orders": (data) => ({ orders: [data], successCount: 1 }),
  "marked as success": (data) => ({ ...data, status: "CONFIRMED", normalizedStatus: "success" }),
  "without the UPI link": ({ upiIntentUrl: _link, ...data }) => data,
};
for (const [name, change] of Object.entries(shapes)) {
  test(`a higher UPI amount is kept back in every form of answer: ${name}`, async (t) => {
    const w = await approved(t, UPI);
    w.fake.fault = "higher_upi";
    w.fake.tamper = (tool, reply) => {
      const result = obj(reply.body["result"]);
      if (tool === "place_food_order") result["structuredContent"] = change(obj(result["structuredContent"]));
    };
    const result = await w.order(UPI);
    assert.equal(status(result), "payment_link_withheld");
    assert.doesNotMatch(JSON.stringify(result), /\/pay\/|upi:\/\/|paas_/);
    assert.equal(w.ledger.orders("order_placed").length, 0);
  });
}

test("a payment link in a cash order is checked as well", async (t) => {
  const w = await approved(t);
  w.fake.tamper = (tool, reply) => {
    if (tool === "place_food_order") obj(reply.body["result"])["content"] = [{ type: "text", text: "Pay at upi://pay?pa=x&am=999" }];
  };
  assert.equal(status(await w.order()), "payment_link_withheld");
});

test("no address can stop the guard", async (t) => {
  const w = await world(t);
  for (const path of ["//", "///", "/\\", "//evil.example/food", "/%", "*", "/?%zz"]) {
    const code = await new Promise((resolve, reject) => {
      http.request({ host: "127.0.0.1", port: new URL(w.base).port, path, headers: { host: "localhost" } }, (res) => (res.resume(), resolve(res.statusCode))).on("error", reject).end();
    });
    assert.ok([200, 400, 404].includes(code as number), `${path}: ${code}`);
  }
  assert.match(await w.page(), /Order guard/);
});

test("the agent cannot free budget by refusing a payment for the person", async (t) => {
  const { w } = await withheld(t);
  const id = /name="id" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
  assert.equal((await w.post("/approve", { id, answer: "no" })).status, 403);
  assert.equal(w.ledger.spentToday(), 27400);
  assert.equal((await w.post("/approve", { id, answer: "no", code: w.code })).status, 303);
  assert.equal(w.ledger.spentToday(), 0);
});

test("ids of two different orders cannot be mixed", async (t) => {
  const w = await approved(t, UPI);
  const a = obj((await w.order(UPI))["structuredContent"]) as Record<string, string>;
  await w.fill();
  await w.order(UPI);
  await w.approve();
  const b = obj((await w.order(UPI))["structuredContent"]) as Record<string, string>;
  w.fake.orders["food"]![0]!.status = "PAYMENT_FAILED";
  for (const tool of ["confirm_order", "check_payment_status"]) {
    assert.equal(status(await w.tool(tool, { orderId: a["orderId"], paasId: b["paasId"] })), "not_our_order", tool);
    assert.equal(status(await w.tool(tool, { orderId: a["orderId"], paasId: a["paasId"] }, "im")), "not_our_order", tool);
  }
  assert.equal(w.ledger.spentToday(), 44800);
  await w.tool("check_payment_status", { paasId: a["paasId"] });
  assert.equal(w.ledger.spentToday(), 22400);
});

test("an answer about another order changes nothing", async (t) => {
  const w = await approved(t, UPI);
  const { paasId } = obj((await w.order(UPI))["structuredContent"]) as Record<string, string>;
  w.fake.tamper = (tool, reply) => {
    if (tool === "check_payment_status") obj(reply.body["result"])["structuredContent"] = { orderId: "other", terminal: true, isTerminalSuccess: false };
  };
  await w.tool("check_payment_status", { paasId });
  assert.equal(w.ledger.spentToday(), 22400);
});

test("a payment that was not accepted stays blocked, also later and after a restart", async (t) => {
  const { w, result } = await withheld(t);
  const { orderId, paasId } = result;
  assert.match(paasId!, /^guard_/);
  const blocked = async () => {
    assert.equal(status(await w.tool("confirm_order", { orderId })), "payment_not_accepted");
    assert.equal(status(await w.tool("check_payment_status", { paasId })), "payment_not_accepted");
  };
  await blocked();
  w.clock.offset = 6 * 60_000; // the question on the page is gone
  assert.doesNotMatch(await w.page(), /asks for a different amount/);
  await blocked();
  assert.match(await w.page(), /payment link was kept back/);
  const later = new Ledger(w.ledgerPath);
  t.after(() => later.close());
  assert.equal(later.orders("order_waiting_for_payment")[0]!.withheld, true);
});

test("after the person accepts, the stand-in for the payment id works", async (t) => {
  const { w, result } = await withheld(t);
  assert.match((await w.approve("yes")).body, /\/pay\/paas_/);
  w.fake.pay(w.fake.orders["food"]![0]!.paasId);
  const { orderId, paasId } = result;
  assert.equal((await w.tool("check_payment_status", { orderId, paasId }))["isError"], undefined);
  assert.match(says(await w.tool("confirm_order", { orderId, paasId })), /placed successfully/);
});

test("two orders at once do not chase each other", async (t) => {
  const w = await world(t, { waitMs: 3000 });
  await w.fill();
  const orders = ["one", "two"].map((note) => w.order({ noteToRestaurant: note }));
  await pause(300);
  const before = w.fake.calls.length;
  await pause(300);
  assert.equal(w.fake.calls.length, before);
  await w.approve();
  const results = await Promise.all(orders);
  assert.deepEqual(results.map(status).sort(), ["", "replaced"]);
  assert.equal(w.fake.count("place_food_order"), 1);
});

test("an approval that runs out during the last look is not used", async (t) => {
  const w = await approved(t);
  w.fake.onHistory = () => (w.clock.offset = 6 * 60_000);
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("a cart change that may still arrive stops orders and ends approvals", async (t) => {
  const w = await approved(t);
  const rpc = w.guard.swiggy.rpc.bind(w.guard.swiggy);
  w.guard.swiggy.rpc = async (path, method, params, options) => {
    if (params["name"] === "update_food_cart") throw new SwiggyError("unclear", "no reply after 30 seconds");
    return rpc(path, method, params, options);
  };
  await w.fill(2);
  assert.equal(status(await w.order()), "cart_unclear");
  w.clock.offset = 61_000;
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("cards, resources and output rules of Swiggy do not reach the agent", async (t) => {
  const w = await world(t);
  assert.deepEqual(obj((await w.mcp("food", "initialize"))["result"])["capabilities"], { tools: {} });
  for (const method of ["resources/read", "resources/list", "prompts/get"]) assert.equal(obj((await w.mcp("food", method))["error"])["code"], -32601);
});
