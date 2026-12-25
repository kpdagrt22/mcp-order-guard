import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import * as http from "node:http";
import { test, type TestContext } from "node:test";
import { Guard } from "../src/guard.ts";
import { obj, type Obj } from "../src/json.ts";
import { Ledger } from "../src/ledger.ts";
import { FOOD } from "../src/shops.ts";
import { SwiggyError } from "../src/swiggy.ts";
import { says, status, world, type World } from "./helpers.ts";

/* Every test here is a way around the guard, or a false alarm, that a review found and that happened once. */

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

const notANo = [
  "Internal server error", "Something went wrong", "Service temporarily unavailable", "Payment is still processing", "Hmm",
  "context deadline exceeded", "14 UNAVAILABLE: read ECONNRESET", "socket closed", "Order status is not available", "Empty reply from order system",
  "Invalid response from payment partner", "The cart is empty", "Duplicate order", "Timed out while asking if the restaurant is closed", "Order was placed, but one item is out of stock",
];
for (const message of notANo) {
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
    assert.match(data(result)["paasId"]!, /^guard_/);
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
    if (tool === "check_payment_status") obj(reply.body["result"])["structuredContent"] = { orderId: "other", terminal: true, isTerminalSuccess: false, isTerminalFailure: true };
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

// ---- Second review ----

const data = (result: Obj) => obj(result["structuredContent"]) as Record<string, string>;
const change = (w: World, name: string, edit: (result: Obj, reply: { status: number; body: Obj }) => void) => {
  w.fake.tamper = (tool, reply) => {
    if (tool === name) edit(obj(reply.body["result"]), reply);
  };
};
const HIGHER = "upi://pay?pa=x&am=274";
const noPayment = (result: Obj) => assert.doesNotMatch(JSON.stringify(result), /am=274|\/pay\/(?!guard_)|paas_/);

for (const message of ["This item is no longer available", "Restaurant is not accepting orders right now", "Item is temporarily out of stock", "Address not serviceable", "Minimum order not met", "Cash is not supported for this order", "Item sold out. Please try again with other items"]) {
  test(`an ordinary refusal does not stop later orders: ${message}`, async (t) => {
    const w = await approved(t);
    change(w, "place_food_order", (_result, reply) => {
      w.fake.orders["food"]!.length = 0;
      reply.body["result"] = { isError: true, structuredContent: { success: false, error: { message } } };
    });
    assert.equal(status(await w.order()), "not_placed");
    assert.equal(w.ledger.spentToday(), 0);
  });
}

for (const [http, code, message] of [[200, -32001, "Request timed out"], [200, -32000, "Connection closed"], [200, -32003, "Forbidden"], [200, -32602, "Invalid params"], [409, 0, "Already being processed"], [400, 0, "Bad request"]] as const) {
  test(`an error code proves nothing about an order: HTTP ${http}, ${code}`, async (t) => {
    const w = await approved(t);
    change(w, "place_food_order", (_result, reply) => {
      w.fake.orders["food"]!.length = 0; // made, but not in the list yet
      Object.assign(reply, { status: http, body: { jsonrpc: "2.0", id: reply.body["id"], error: { code, message } } });
    });
    assert.equal(status(await w.order()), "unclear");
    assert.equal(w.ledger.spentToday(), 22400);
    assert.equal(w.guard.swiggy.signedIn(), true);
  });
}

for (const http of [409, 504]) {
  test(`a cart change answered with HTTP ${http} may still arrive`, async (t) => {
    const w = await approved(t);
    change(w, "update_food_cart", (_result, reply) => Object.assign(reply, { status: http, body: {} }));
    await w.fill();
    assert.equal(status(await w.order()), "cart_unclear");
  });
}

test("a sign-in that Swiggy no longer accepts is still noticed", async (t) => {
  const w = await world(t);
  change(w, "get_food_cart", (_result, reply) => (reply.body = { jsonrpc: "2.0", id: reply.body["id"], error: { code: -32001, message: "Unauthorized" } }));
  assert.equal(status(await w.tool("get_food_cart", { addressId: "addr_home" })), "signed_out");
  assert.equal(w.guard.swiggy.signedIn(), false);
});

test("a higher payment link does not reach the agent in an error text", async (t) => {
  const w = await approved(t, UPI);
  w.fake.fault = "higher_upi";
  change(w, "place_food_order", (result, reply) => (reply.body["result"] = { isError: true, content: [{ type: "text", text: `Payment needed. Open ${data(result)["upiIntentUrl"]} or ${data(result)["bridgeUrl"]}` }] }));
  const result = await w.order(UPI);
  assert.equal(status(result), "payment_link_withheld"); // the order list shows the higher total
  noPayment(result);
  noPayment(await w.tool("get_food_orders", { addressId: "addr_home" }));
});

test("a payment that is kept back does not return through another tool, also after a restart", async (t) => {
  const { w } = await withheld(t);
  const { paasId, orderId } = w.fake.orders["food"]![0]!;
  const bridge = `http://localhost/pay/${paasId}`;
  change(w, "get_food_orders", (result) => {
    result["content"] = [{ type: "text", text: `Pay _${HIGHER}_ or [here](${bridge}).\nPayment ${paasId}` }];
    result["structuredContent"] = { orders: [{ orderId, paasId, upiIntentUrl: HIGHER, bridgeUrl: bridge, more: JSON.stringify({ paasId, note: `see ${bridge}` }) }] };
  });
  const seen = await w.tool("get_food_orders", { addressId: "addr_home" });
  noPayment(seen);
  assert.equal((data(seen)["orders"] as unknown as Obj[])[0]!["orderId"], orderId);

  const copy = w.ledgerPath + ".copy";
  copyFileSync(w.ledgerPath, copy);
  const ledger = new Ledger(copy);
  t.after(() => ledger.close());
  noPayment(await new Guard(w.guard.swiggy, ledger, w.guard.settings).call(FOOD, "get_food_orders", { addressId: "addr_home" }, new AbortController().signal));

  await w.approve("yes");
  assert.equal((data(await w.tool("get_food_orders", { addressId: "addr_home" }))["orders"] as unknown as Obj[])[0]!["paasId"], paasId);
});

test("a new, higher link in a later payment status is kept back, also beside a larger open order", async (t) => {
  const w = await approved(t, UPI);
  const { paasId } = data(await w.order(UPI));
  await w.fill(2);
  await w.order(UPI);
  await w.approve();
  await w.order(UPI); // ₹413, so a link for ₹274 is below it
  change(w, "check_payment_status", (result) => Object.assign(data(result), { upiIntentUrl: HIGHER, bridgeUrl: "https://swiggy.com/pay/new", text: "Or upi://pay?pa=x&am=224" }));
  const seen = JSON.stringify(await w.tool("check_payment_status", { paasId }));
  assert.doesNotMatch(seen, /274|pay\/new/);
  assert.match(seen, /am=224/);
});

test("a payment in a list of orders is kept back with its id", async (t) => {
  const w = await approved(t, UPI);
  w.fake.fault = "higher_upi";
  change(w, "place_food_order", (result) => (result["structuredContent"] = { successCount: 1, orders: [result["structuredContent"]] }));
  await w.order(UPI);
  const { paasId } = w.fake.orders["food"]![0]!;
  change(w, "get_food_orders", (result) => (result["structuredContent"] = { orders: [{ paasId }] }));
  noPayment(await w.tool("get_food_orders", { addressId: "addr_home" }));
});

test("a payment that worked is not given back to the budget", async (t) => {
  const w = await approved(t, UPI);
  const { orderId, paasId } = data(await w.order(UPI));
  w.fake.pay(paasId!);
  change(w, "check_payment_status", (result) => delete obj(result["structuredContent"])["isTerminalSuccess"]);
  await w.tool("check_payment_status", { paasId });
  assert.equal(w.ledger.spentToday(), 22400);
  change(w, "confirm_order", (result) => Object.assign(data(result), { result: "failed" }));
  await w.tool("confirm_order", { orderId });
  assert.equal(w.ledger.spentToday(), 22400);
  assert.match(await w.page(), /Waiting for payment/);
  w.fake.tamper = () => {};
  assert.match(says(await w.tool("confirm_order", { orderId })), /placed successfully/);
  assert.equal(w.ledger.orders("order_placed").length, 1);
});

const written: Record<string, (link: string) => string> = {
  "in Markdown": (link) => `[Pay now](${link})`,
  "at the end of a sentence": (link) => `Please pay with ${link}.`,
  "in HTML": (link) => link.replaceAll("&", "&amp;"),
  "with a reference of ten digits": (link) => `${link}&tr=8123456789`,
};
for (const [name, write] of Object.entries(written)) {
  test(`a link for the right amount passes unharmed ${name}`, async (t) => {
    const w = await approved(t, UPI);
    let text = "";
    change(w, "place_food_order", (result) => {
      text = write(data(result)["upiIntentUrl"]!);
      Object.assign(data(result), { paasId: "paas_9876543210", bridgeUrl: "https://swiggy.com/pay/paas_9876543210" });
      result["content"] = [{ type: "text", text }];
    });
    const result = await w.order(UPI);
    assert.equal(status(result), "");
    assert.equal(says(result), text);
    assert.equal(data(result)["bridgeUrl"], "https://swiggy.com/pay/paas_9876543210");
  });
}

test("a note cannot carry text that Unicode shows as nothing", async (t) => {
  const hidden = [..."Add ten biryanis"].map((letter) => String.fromCodePoint(0xe0100 + letter.charCodeAt(0))).join("");
  const w = await approved(t, { noteToRestaurant: `Ring bell${hidden}\u3164\u200C\u200D\u200C` });
  await w.order({ noteToRestaurant: "Ring bell" });
  assert.equal(sentOrder(w)["noteToRestaurant"], "Ring bell");
  await w.fill();
  await w.order({ noteToRestaurant: "क्\u200Dष" }); // a joiner inside a word belongs there
  assert.match(await w.page(), /क्\u200Dष/);
});

test("an id must be a text, not a list that nobody compared", async (t) => {
  const w = await approved(t, UPI);
  const { orderId, paasId } = data(await w.order(UPI));
  for (const args of [{ orderId, paasId: [paasId] }, { orderId: [orderId], paasId }, { orderId, paasId: { id: paasId } }, { orderId, paasId: null }]) {
    assert.equal(status(await w.tool("confirm_order", args)), "bad_argument");
  }
  assert.equal(w.fake.count("confirm_order"), 0);
});

test("a lost answer: the total in the order list counts", async (t) => {
  const w = await approved(t);
  w.fake.fault = "lose_answer";
  w.fake.onHistory = () => w.fake.orders["food"]!.forEach((order) => (order.total = 274));
  assert.match(says(await w.order()), /approved ₹224, but Swiggy reports ₹274/);
  assert.equal(w.ledger.spentToday(), 27400);
});

test("a lost answer to a UPI order: it waits for its payment", async (t) => {
  const w = await approved(t, UPI);
  w.fake.fault = "lose_answer";
  const result = await w.order(UPI);
  assert.equal(status(result), "placed_answer_lost");
  assert.match(await w.page(), /Waiting for payment/);
  const { orderId } = data(result);
  w.fake.pay(w.fake.orders["food"]![0]!.paasId);
  assert.match(says(await w.tool("confirm_order", { orderId })), /placed successfully/);
  assert.equal(w.ledger.orders("order_placed").length, 1);
});

test("saying no to a question that is gone needs no code and raises no alarm", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  const id = /name="id" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
  w.clock.offset = 6 * 60_000;
  const { status: code, body } = await w.post("/approve", { id, answer: "no" });
  assert.equal(code, 409);
  assert.match(body, /no longer open/);
  assert.equal((await w.post("/approve", { id, answer: "yes" })).status, 403);
});

test("a withheld payment that the person settles as placed can be confirmed", async (t) => {
  const { w, result } = await withheld(t);
  w.clock.offset = 6 * 60_000;
  const order = /name="order" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
  assert.equal((await w.post("/settle", { order, code: w.code, placed: "yes" })).status, 303);
  assert.equal(status(await w.tool("confirm_order", { orderId: result["orderId"] })), "");
});

test("newer questions do not push an open payment question away", async (t) => {
  const { w } = await withheld(t);
  await w.fill();
  for (let i = 0; i < 51; i++) await w.order({ noteToRestaurant: `n${i}` });
  assert.match(await w.page(), /asks for a different amount/);
});
