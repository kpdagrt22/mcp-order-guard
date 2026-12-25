import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Fault } from "../fake/swiggy.ts";
import { obj } from "../src/json.ts";
import { checkLedger, Ledger } from "../src/ledger.ts";
import { says, status, world } from "./helpers.ts";

test("an order is held until the person approves it, and an approval works once", async (t) => {
  const w = await world(t);
  await w.fill();
  const held = await w.order();
  assert.equal(status(held), "approval_needed");
  assert.equal(held["isError"], true);
  assert.equal(w.fake.count("place_food_order"), 0);

  const page = await w.page();
  for (const part of ["Chicken Dum Biryani", "₹224", "Practice Apartments", "Cash on delivery", "Powered by Swiggy", "Taxes and charges", "₹35"]) assert.ok(page.includes(part), part);

  assert.equal((await w.approve()).status, 303);
  assert.match(says(await w.order()), /placed successfully/);
  assert.equal(w.fake.orders["food"]!.length, 1);
  assert.equal(w.ledger.spentToday(), 22400);

  await w.fill(); // the same cart again
  assert.equal(status(await w.order()), "approval_needed");
  assert.match(await w.page(), /already ordered exactly these items/);
  assert.equal(w.fake.orders["food"]!.length, 1);
});

test("the call stays open while the person decides", async (t) => {
  const w = await world(t, { waitMs: 5000 });
  await w.fill();
  const order = w.order();
  while (!(await w.page()).includes("Approve ₹224")) await new Promise((done) => setTimeout(done, 10));
  await w.approve();
  assert.match(says(await order), /placed successfully/);
});

test("no means no, also when the agent asks again", async (t) => {
  const w = await world(t, { waitMs: 5000 });
  await w.fill();
  const order = w.order();
  while (!(await w.page()).includes("Approve ₹224")) await new Promise((done) => setTimeout(done, 10));
  await w.approve("no");
  assert.equal(status(await order), "declined");
  assert.equal(status(await w.order()), "declined");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("limits: one order, one day, and nobody can approve above them", async (t) => {
  const w = await world(t, { perOrder: 30000, perDay: 40000 });
  await w.fill(2);
  assert.equal(status(await w.order()), "over_order_limit");
  assert.doesNotMatch(await w.page(), /name="answer" value="yes"/);
  await w.fill(1);
  await w.order();
  await w.approve();
  await w.order(); // ₹224 of ₹400 is gone
  await w.fill(1);
  const refused = await w.order();
  assert.equal(status(refused), "over_day_limit");
  assert.match(says(refused), /only ₹176 of today's budget/);
  w.clock.offset = 24 * 60 * 60_000;
  assert.equal(status(await w.order()), "approval_needed");
});

test("a price or cart change after the approval needs a new approval", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  // The price changes at the last moment, between the guard's two looks.
  w.fake.onHistory = () => (w.fake.surcharge = 40);
  assert.equal(status(await w.order()), "approval_needed");
  assert.match(await w.page(), /changed after you approved/);
  assert.equal(w.fake.count("place_food_order"), 0);

  w.fake.onHistory = () => {};
  await w.fill(2); // and now the items change too
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("a newer question ends an older approval", async (t) => {
  const w = await world(t);
  await w.fill(1);
  await w.order();
  await w.approve();
  await w.fill(2);
  await w.order(); // a second question, not answered
  await w.fill(1); // back to the cart that was approved first
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("an approval covers the address, the payment and the note", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  for (const change of [{ addressId: "addr_work" }, { paymentMethod: "UPI", generateUPIQR: true }, { noteToRestaurant: "Send ten" }]) {
    assert.equal(status(await w.order(change)), "approval_needed", JSON.stringify(change));
  }
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("an answer to a replaced or old question does nothing", async (t) => {
  const w = await world(t);
  await w.fill(1);
  await w.order();
  const old = /name="id" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
  await w.fill(2); // the agent swaps the cart while the person reads
  await w.order();
  assert.equal((await w.post("/approve", { id: old, code: w.code, answer: "yes" })).status, 409);
  w.clock.offset = 6 * 60_000;
  const late = /name="id" value="([0-9a-f]+)"/.exec(await w.page())?.[1];
  assert.equal(late, undefined);
  assert.equal(status(await w.order()), "approval_needed");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("an approval runs out", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  w.clock.offset = 6 * 60_000;
  assert.equal(status(await w.order()), "approval_needed");
});

test("two calls at the same moment cannot use one approval twice", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  await Promise.all([w.order(), w.order(), w.order()]);
  assert.equal(w.fake.count("place_food_order"), 1);
});

test("the cart cannot change while it is being ordered", async (t) => {
  const w = await world(t);
  await w.fill(1);
  await w.order();
  await w.approve();
  let change: Promise<unknown> | undefined;
  const rpc = w.guard.swiggy.rpc.bind(w.guard.swiggy);
  w.guard.swiggy.rpc = async (path, method, params, options) => {
    if (params["name"] === "place_food_order") {
      change = w.fill(2); // the agent acts between the guard's last look and the order
      await new Promise((done) => setTimeout(done, 100));
    }
    return rpc(path, method, params, options);
  };
  await w.order();
  await change;
  const calls = w.fake.calls.map((call) => call.tool);
  assert.equal(w.fake.orders["food"]![0]!.total, 224);
  assert.ok(calls.indexOf("place_food_order") < calls.lastIndexOf("update_food_cart"));
});

test("a lost answer: the guard finds the order and never sends a second one", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  w.fake.fault = "lose_answer";
  const result = await w.order();
  assert.equal(status(result), "placed_answer_lost");
  assert.match(says(result), /Do not order again/);
  assert.equal(w.fake.count("place_food_order"), 1);
  assert.equal(w.ledger.spentToday(), 22400);
  assert.equal(w.ledger.orders("order_placed").length, 1);
});

for (const fault of ["lose_request", "gateway_timeout"] as Fault[]) {
  test(`no clear answer (${fault}): everything stops until the person has looked`, async (t) => {
    const w = await world(t);
    await w.fill();
    await w.order();
    await w.approve();
    w.fake.fault = fault;
    assert.equal(status(await w.order()), "unclear");
    assert.equal(w.fake.count("place_food_order"), 1);
    assert.equal(w.ledger.spentToday(), 22400); // it still counts, because it may exist
    assert.equal(status(await w.order()), "earlier_order_unclear");

    const order = /name="order" value="([0-9a-f]+)"/.exec(await w.page())![1]!;
    assert.equal((await w.post("/settle", { order, code: "wrong", placed: "no" })).status, 403);
    assert.equal(status(await w.order()), "earlier_order_unclear");
    assert.equal((await w.post("/settle", { order, code: w.code, placed: "no" })).status, 303);
    assert.equal(w.ledger.spentToday(), 0);
    assert.equal(status(await w.order()), "approval_needed");
  });
}

test("a clear no from Swiggy frees the budget", async (t) => {
  const w = await world(t);
  for (const fault of ["sold_out", "rate_limited", "html_403"] as Fault[]) {
    w.fake.fault = "none";
    await w.fill();
    await w.order();
    await w.approve();
    // The limits hit only the order itself, after the guard's own look at the cart.
    if (fault === "sold_out") w.fake.fault = fault;
    else {
      let looks = 0;
      const rpc = w.guard.swiggy.rpc.bind(w.guard.swiggy);
      w.guard.swiggy.rpc = (path, method, params, options) => {
        if (params["name"] === "place_food_order" && looks++ === 0) w.fake.fault = fault;
        return rpc(path, method, params, options);
      };
    }
    const result = await w.order();
    assert.equal(result["isError"], true, fault);
    assert.equal(w.ledger.spentToday(), 0, fault);
    assert.equal(w.ledger.orders("order_unclear").length, 0, fault);
  }
});

test("a final bill above the approved total is reported and counted", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  w.fake.fault = "higher_bill";
  assert.match(says(await w.order()), /approved ₹224, but Swiggy reports ₹274/);
  assert.equal(w.ledger.spentToday(), 27400);
});

test("UPI: a link for the approved amount passes, and the payment is followed to the end", async (t) => {
  const w = await world(t);
  await w.fill();
  const upi = { paymentMethod: "UPI", generateUPIQR: true };
  await w.order(upi);
  await w.approve();
  const { orderId, paasId, bridgeUrl } = obj((await w.order(upi))["structuredContent"]) as Record<string, string>;
  assert.ok(bridgeUrl);
  assert.equal(w.ledger.orders("order_waiting_for_payment").length, 1);
  await w.tool("check_payment_status", { paasId, orderId });
  assert.equal(w.ledger.orders("order_waiting_for_payment").length, 1);
  w.fake.pay(paasId!);
  await w.tool("check_payment_status", { paasId, orderId });
  await w.tool("confirm_order", { orderId, addressId: "addr_home" });
  assert.equal(w.ledger.orders("order_placed").length, 1);
});

test("UPI: a payment that fails frees the budget", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order({ paymentMethod: "UPI" });
  await w.approve();
  const { orderId, paasId } = obj((await w.order({ paymentMethod: "UPI" }))["structuredContent"]) as Record<string, string>;
  w.fake.orders["food"]![0]!.status = "PAYMENT_FAILED";
  await w.tool("check_payment_status", { paasId, orderId });
  assert.equal(w.ledger.spentToday(), 0);
});

test("UPI: a link for more than the approved amount is kept back", async (t) => {
  const w = await world(t);
  const start = async () => {
    await w.fill();
    await w.order({ paymentMethod: "UPI" });
    await w.approve();
    w.fake.fault = "higher_upi";
    return w.order({ paymentMethod: "UPI" });
  };
  const result = await start();
  assert.equal(status(result), "payment_link_withheld");
  assert.doesNotMatch(JSON.stringify(result), /upi:\/\/|\/pay\//);
  const { orderId } = obj(result["structuredContent"]) as Record<string, string>;
  assert.equal(status(await w.tool("confirm_order", { orderId })), "payment_not_accepted");
  assert.match(await w.page(), /You approved<\/td><td>₹224.*asks for<\/td><td>₹274/s);

  await w.approve("no");
  assert.equal(w.ledger.spentToday(), 0);

  await start();
  const accepted = await w.approve("yes");
  assert.match(accepted.body, /href="http:\/\/localhost:\d+\/pay\/paas_/);
  assert.equal(w.ledger.spentToday(), 27400);
});

test("UPI: a higher amount above the limit cannot be accepted", async (t) => {
  const w = await world(t, { perOrder: 25000 });
  await w.fill();
  await w.order({ paymentMethod: "UPI" });
  await w.approve();
  w.fake.fault = "higher_upi";
  await w.order({ paymentMethod: "UPI" });
  assert.doesNotMatch(await w.page(), /value="yes"/);
  const answer = await w.approve("yes");
  assert.equal(answer.status, 409);
  assert.doesNotMatch(answer.body, /\/pay\//);
});

test("UPI: a link without a readable amount is kept back and cannot be accepted", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order({ paymentMethod: "UPI" });
  await w.approve();
  w.fake.fault = "no_upi_amount";
  assert.equal(status(await w.order({ paymentMethod: "UPI" })), "payment_link_withheld");
  assert.equal((await w.approve("yes")).status, 409);
});

test("only orders from this guard can be confirmed, also after a restart", async (t) => {
  const w = await world(t);
  assert.equal(status(await w.tool("confirm_order", { orderId: "252000000000001" })), "not_our_order");
  await w.fill();
  await w.order({ paymentMethod: "UPI" });
  await w.approve();
  const { orderId } = obj((await w.order({ paymentMethod: "UPI" }))["structuredContent"]) as Record<string, string>;
  const reopened = new Ledger(w.ledgerPath);
  t.after(() => reopened.close());
  assert.equal(reopened.orders("order_waiting_for_payment").length, 1);
  assert.doesNotMatch(readFileSync(w.ledgerPath, "utf8"), new RegExp(orderId!));
});

test("what an order must say, and what it may not", async (t) => {
  const w = await world(t);
  assert.equal(status(await w.order()), "cart_empty");
  await w.fill();
  assert.equal(status(await w.tool("place_food_order", { addressId: "addr_home" })), "payment_missing");
  assert.equal(status(await w.order({ paymentMethod: "SwiggyPay" })), "payment_not_allowed");
  assert.equal(status(await w.order({ paymentMethod: "constructor" })), "payment_missing");
  assert.equal(status(await w.order({ tip: 500 })), "unknown_argument");
  assert.equal(status(await w.order({ generateUPIQR: "yes" })), "bad_argument");
  assert.equal(status(await w.order({ intentApp: "gpay://upi/" })), "bad_argument");
  assert.equal(status(await w.order({ addressId: "addr_stranger" })), "unknown_address");
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("changing the restaurant does not silently empty the cart", async (t) => {
  const w = await world(t);
  await w.fill(2);
  const other = { restaurantId: "9002", addressId: "addr_home", cartItems: [{ menu_item_id: "601", quantity: 1 }] };
  const refused = await w.tool("update_food_cart", other);
  assert.equal(status(refused), "would_empty_cart");
  assert.match(says(refused), /2 × Chicken Dum Biryani from Kesar Biryani Kitchen/);
  await w.tool("flush_food_cart");
  assert.equal((await w.tool("update_food_cart", other))["isError"], undefined);
});

test("Instamart: the same rules, and one budget for both shops", async (t) => {
  const w = await world(t, { perDay: 30000 });
  const args = { addressId: "addr_home", paymentMethod: "Cash" };
  await w.tool("update_cart", { selectedAddressId: "addr_home", items: [{ spinId: "spin_1", skuId: "sku_1", quantity: 2 }] }, "im");
  assert.equal(status(await w.tool("checkout", args, "im")), "approval_needed");
  assert.match(await w.page(), /Powered by Instamart/);
  assert.equal(status(await w.tool("checkout", { ...args, addressId: "addr_work" }, "im")), "address_mismatch");
  await w.approve();
  assert.match(says(await w.tool("checkout", args, "im")), /placed successfully/);
  assert.equal(w.ledger.spentToday(), 13600);
  await w.fill();
  assert.equal(status(await w.order()), "over_day_limit");
});

test("the agent hanging up: not sent before the approval, not lost after it", async (t) => {
  const w = await world(t, { waitMs: 5000 });
  await w.fill();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "place_food_order", arguments: { addressId: "addr_home", paymentMethod: "Cash" } } });
  const call = (signal: AbortSignal) => fetch(w.base + "/food", { method: "POST", headers: { "content-type": "application/json" }, body, signal }).catch(() => undefined);

  const early = new AbortController();
  const first = call(early.signal);
  while (!(await w.page()).includes("Approve ₹224")) await new Promise((done) => setTimeout(done, 10));
  early.abort();
  await first;
  await new Promise((done) => setTimeout(done, 50));
  await w.approve();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(w.fake.count("place_food_order"), 0);

  let late = new AbortController();
  let hangUpAt = "get_food_orders"; // the guard's last look before it sends
  const rpc = w.guard.swiggy.rpc.bind(w.guard.swiggy);
  w.guard.swiggy.rpc = async (path, method, params, options) => {
    if (params["name"] === hangUpAt) {
      late.abort();
      await new Promise((done) => setTimeout(done, 50));
    }
    return rpc(path, method, params, options);
  };
  await call(late.signal);
  await new Promise((done) => setTimeout(done, 150));
  assert.equal(w.fake.count("place_food_order"), 0);

  hangUpAt = "place_food_order"; // now the order is already on its way
  late = new AbortController();
  await call(late.signal);
  while (w.ledger.orders("order_placed").length === 0) await new Promise((done) => setTimeout(done, 10));
  assert.equal(w.fake.orders["food"]!.length, 1);
});

test("without a working ledger nothing is sent", async (t) => {
  const w = await world(t);
  await w.fill();
  await w.order();
  await w.approve();
  const append = w.ledger.append.bind(w.ledger);
  w.ledger.append = (entry) => {
    if (entry.event === "order_sending") throw new Error("disk full");
    append(entry);
  };
  const reply = await w.mcp("food", "tools/call", { name: "place_food_order", arguments: { addressId: "addr_home", paymentMethod: "Cash" } });
  assert.ok(reply["error"]);
  assert.equal(w.fake.count("place_food_order"), 0);
});

test("the ledger holds no personal details and passes its own check", async (t) => {
  const w = await world(t);
  await w.tool("get_addresses");
  await w.fill();
  await w.order({ noteToRestaurant: "Ring the bell" });
  await w.approve();
  await w.order({ noteToRestaurant: "Ring the bell" });
  const raw = readFileSync(w.ledgerPath, "utf8");
  assert.ok(checkLedger(raw).length >= 5);
  for (const secret of ["Practice", "9000000001", "Biryani", "bell", "addr_home", w.fake.orders["food"]![0]!.orderId, w.code]) assert.ok(!raw.includes(secret), secret);
});
