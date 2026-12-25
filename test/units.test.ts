import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GuardCode } from "../src/approvals.ts";
import { paymentLinks, safeLink, upiAmount } from "../src/links.ts";
import { parseJson } from "../src/json.ts";
import { checkLedger, Ledger } from "../src/ledger.ts";
import { parseMoney, showMoney } from "../src/money.ts";
import { forAgent } from "../src/privacy.ts";
import { clean, proposalHash, readFoodCart, readInstamartCart } from "../src/shops.ts";
import { readTool } from "../src/swiggy.ts";

test("money: reads only plain amounts, exactly, and rounds up", () => {
  const good: [unknown, number][] = [[225, 22500], [50.29, 5029], ["50.291", 5030], ["50.290", 5029], [0, 0], ["₹1,234.50", 123450], ["Rs. 99", 9900], ["₹\u00a0412", 41200], [0.1 + 0.2, 31], [175.48, 17548]];
  for (const [input, paise] of good) assert.equal(parseMoney(input), paise, String(input));
  for (const bad of [undefined, null, "", "FREE", -5, "-5", "1e3", 1e21, "12.3.4", NaN, Infinity, true, {}, [5], "99999999999"]) assert.equal(parseMoney(bad), undefined, String(bad));
  assert.deepEqual([0, 5, 41200, 52871, 12345650].map(showMoney), ["₹0", "₹0.05", "₹412", "₹528.71", "₹1,23,456.50"]);
});

test("json: long ids keep every digit", () => {
  assert.equal(JSON.stringify(parseJson('{"orderId":252264786129305123456,"n":1.5}')), '{"orderId":252264786129305123456,"n":1.5}');
});

test("UPI link: the highest amount counts, and a missing one is noticed", () => {
  assert.equal(upiAmount("upi://pay?pa=x&am=260&amount=260.00"), 26000);
  assert.equal(upiAmount("upi://pay?am=1&amount=260"), 26000);
  assert.equal(upiAmount("upi://pay?am=1&am=260"), 26000);
  assert.equal(upiAmount("gpay://upi/pay?pa=x&am=181#am=1"), 18100);
  for (const link of ["", "upi://pay?pa=x", "upi://pay?am=abc", "upi://pay?am=10&amount=many"]) assert.equal(upiAmount(link), undefined, link);
});

test("payment links: only Swiggy's own domain", () => {
  const base = new URL("https://mcp.swiggy.com");
  assert.equal(safeLink("https://pay.swiggy.com/x", base), "https://pay.swiggy.com/x");
  for (const bad of ["https://swiggy.com.evil.example/x", "https://evilswiggy.com/", "http://pay.swiggy.com/", "javascript:alert(1)", "", "nonsense"]) assert.equal(safeLink(bad, base), "", bad);
});

test("text shown to a person has no hidden or direction-changing characters", () => {
  assert.equal(clean("Tea\u202E05₹\u200B\n\tnow"), "Tea 05₹ now");
  assert.equal(clean("क्‍ष"), "क्‍ष"); // the joiner that Hindi needs stays
  assert.equal([...clean("x".repeat(500))].length, 141);
});

test("payment links are found wherever they are", () => {
  const link = "upi://pay?pa=x&am=274";
  assert.deepEqual(paymentLinks({ orders: [{ deep: { upiIntentUrl: link } }] }).upi, [link]);
  assert.deepEqual(paymentLinks({ content: [{ text: `Pay here: ${link} now` }] }).upi, [link]);
  assert.deepEqual(paymentLinks({ content: [{ text: JSON.stringify({ a: link }).replace("&", "\\u0026") }] }).upi, [link]);
  assert.deepEqual(paymentLinks({ upiIntentUrl: "strange" }).upi, ["strange"]); // counts, and has no readable amount
  assert.deepEqual(paymentLinks({ text: "Order placed. See https://swiggy.com/orders?id=5" }).upi, []);
});

test("phone numbers are removed in every form, ids stay", () => {
  const result = forAgent({
    content: [
      { type: "text", text: "Home, phone 9000000001 or +91 90000 00001 or 09000000001, id 9876543210, order 252264786129305" },
      { type: "text", text: '{"mobile": 9000000002, "orderId": 9876543210, "note": "call 9000000003"}' },
      { type: "resource", resource: { text: "9000000004" } },
    ],
    structuredContent: { id: "9876543210", phone_number: "x", contactNumber: 9000000005, selectedAddressDetails: { mobile: "9000000002", area: "Tower 2, +919000000006" }, total: 224.5 },
    _meta: { phone: "9000000007" },
  });
  const seen = JSON.stringify(result);
  assert.doesNotMatch(seen, /90000 ?0000/);
  assert.equal(seen.match(/9876543210/g)?.length, 3);
  assert.match(seen, /252264786129305/);
  assert.deepEqual((result["structuredContent"] as { total: number }).total, 224.5);
});

test("ids and app names that look like phones or contain the word stay", () => {
  const honest = {
    content: [{ type: "text", text: 'Found 1:\n[{"id":"9123456789"}]' }, { type: "text", text: "Order 9123456789, ref ORD9876543210, prices 650-700 and 1200" }],
    structuredContent: { itemIds: ["9123456788"], sku: "8123456789", upiApps: { phonepe: "phonepe://pay" }, bridgeUrl: "https://swiggy.com/pay/9876543211" },
  };
  assert.deepEqual(forAgent(honest), honest);
});

test("phone numbers are found in more forms, also when an id repeats them", () => {
  for (const phone of ["00919000000001", "0091 90000 00001", "(+91) 900 000 0001", "9000-000-001", "900.000.0001", "mob9000000001", "https://wa.me/919000000001"]) {
    assert.match(JSON.stringify(forAgent({ content: [{ type: "text", text: `Call ${phone}` }] })), /phone hidden/, phone);
  }
  const seen = JSON.stringify(forAgent({ structuredContent: { userId: "9000000001", orderId: "x-9000000002", phoneNumber: "+91 90000 00002" } }));
  assert.doesNotMatch(seen, /900000000/);
});

test("a very long text does not slow the guard down", () => {
  const start = performance.now();
  for (const words of ["a".repeat(200_000), "://".repeat(60_000), "9".repeat(200_000), "\n".repeat(200_000)]) {
    paymentLinks({ words });
    forAgent({ content: [{ type: "text", text: words }] });
  }
  assert.ok(performance.now() - start < 3000);
});

test("tool results: both documented shapes, and both ways to fail", () => {
  assert.deepEqual(readTool({ structuredContent: { a: 1 }, content: [{ type: "text", text: "prose" }] }), { data: { a: 1 } });
  assert.deepEqual(readTool({ content: [{ type: "text", text: '{"success":true,"data":{"a":1},"b":2}' }] }), { data: { b: 2, a: 1 } });
  assert.equal(readTool({ isError: true, content: [{ type: "text", text: "no luck" }] }).error, "no luck");
  assert.equal(readTool({ content: [{ type: "text", text: '{"success":false,"error":{"message":"shut"}}' }] }).error, "shut");
});

test("cart: refuses a total it cannot read, and points out unexplained charges", () => {
  const item = { menu_item_id: "1", name: "Dosa", quantity: 1, total: 225 };
  assert.throws(() => readFoodCart({ data: { items: [item], pricing: {} } }, "a"), /no total/);
  assert.throws(() => readInstamartCart({ items: [{ spinId: "1", quantity: 1 }], billBreakdown: { toPay: { value: "soon" } } }, "a"), /no total/);
  // The numbers from issue #121.
  const cart = readFoodCart({ data: { items: [item], pricing: { item_total: 225, delivery_charge: 88, taxes_and_charges: 50.29, to_pay: 892 } } }, "a");
  assert.match(cart.notes[0]!, /₹528\.71 of the total is not explained/);
  // The numbers from issue #151, where only rounding differs.
  assert.deepEqual(readFoodCart({ data: { items: [item], pricing: { item_total: 145, delivery_charge: 0, taxes_and_charges: 30.48, to_pay: 175 } } }, "a").notes, []);
  assert.throws(() => readInstamartCart({ items: [], selectedAddressDetails: { id: "b" } }, "a"), /different address/);
});

test("an approval covers every detail a person sees", () => {
  const make = (change: object = {}, cart: object = {}) =>
    proposalHash({ cart: { ...readFoodCart({ data: { restaurant: { id: 1, name: "A" }, items: [{ menu_item_id: "1", name: "Dosa", quantity: 1, total: 100, addons: [{ name: "Ghee" }] }], pricing: { to_pay: 100 } } }, "home"), ...cart }, args: {}, payment: "UPI", note: "", duplicate: false, ...change });
  const hashes = [make(), make({ payment: "Cash on delivery" }), make({ args: { a: 1 } }), make({ note: "double it" }), make({ duplicate: true }), make({}, { total: 10001 }), make({}, { addressId: "work" }), make({}, { items: [] }), make({}, { restaurantId: "2" })];
  assert.equal(new Set(hashes).size, hashes.length);
  assert.equal(make(), make());
});

test("guard code: forgiving to read, impossible to guess, and nobody gets locked out", () => {
  const said: string[] = [];
  const code = new GuardCode((line) => said.push(line));
  const right = /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(said[0]!)![0];
  assert.doesNotMatch(right, /[01OIL]/);
  for (const same of [right, right.toLowerCase(), ` ${right.replace("-", " ")} `]) assert.equal(code.check(same), true);
  for (const odd of ["", " ", right.slice(1), right + "A", "x".repeat(10_000)]) assert.equal(code.check(odd), false);
  for (let i = 0; i < 500; i++) code.check("AAAA-AAAA");
  assert.equal(code.check(right), true);
  assert.equal(said.length, 4); // the code and three warnings, not five hundred
});

const scratch = (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), "ledger-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, "l.jsonl");
};
const IST = (text: string) => Date.parse(text + "+05:30");

test("ledger: everything counts as spent unless it is known not to be placed", (t) => {
  let now = IST("2026-12-25T23:59:00");
  const ledger = new Ledger(scratch(t), () => now);
  t.after(() => ledger.close());
  (["order_placed", "order_waiting_for_payment", "order_unclear", "order_not_placed"] as const).forEach((event, i) => {
    ledger.append({ event: "order_sending", order: `o${i}`, paise: 10000 });
    ledger.append({ event, order: `o${i}` });
  });
  ledger.append({ event: "order_sending", order: "last", paise: 10000 });
  assert.equal(ledger.spentToday(), 40000);
  ledger.append({ event: "order_placed", order: "last", paise: 15000 });
  assert.equal(ledger.spentToday(), 45000);
  now = IST("2026-12-26T00:01:00");
  assert.equal(ledger.spentToday(), 0);
});

test("ledger: a restart keeps the budget and marks an interrupted order as unclear", (t) => {
  const path = scratch(t);
  const first = new Ledger(path);
  first.append({ event: "order_sending", order: "a", paise: 30000, server: "food" });
  first.append({ event: "order_sending", order: "b", paise: 5000, server: "food" });
  first.append({ event: "order_placed", order: "b" });
  first.close();
  // The computer also lost power in the middle of the last line.
  writeFileSync(path, readFileSync(path, "utf8").slice(0, -30));
  const second = new Ledger(path);
  t.after(() => second.close());
  assert.deepEqual(second.orders("order_unclear").map((o) => o.id), ["a", "b"]);
  assert.equal(second.spentToday(), 35000);
  second.append({ event: "allowed" }); // the repaired file can be continued
});

test("ledger: a changed file is refused", (t) => {
  const path = scratch(t);
  const ledger = new Ledger(path);
  for (const order of ["a", "b", "c"]) {
    ledger.append({ event: "order_sending", order, paise: 50000 });
    ledger.append({ event: "order_placed", order });
  }
  ledger.close();
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  const changed: Record<string, string> = {
    "amount lowered": raw.replace('"paise":50000', '"paise":100'),
    "field added": raw.replace('"event":', '"note":"x","event":'),
    "line removed": [lines[0], ...lines.slice(2)].join("\n"),
    "start removed": lines.slice(2).join("\n"),
    "blank line": raw + "\n",
  };
  for (const [what, text] of Object.entries(changed)) {
    writeFileSync(path, text);
    assert.throws(() => new Ledger(path).close(), /ledger line \d/, what);
  }
});

test("ledger: an order moves only from the expected state", (t) => {
  const ledger = new Ledger(scratch(t));
  t.after(() => ledger.close());
  ledger.append({ event: "order_sending", order: "a", paise: 100 });
  assert.equal(ledger.move("a", { event: "order_not_placed" }, "order_unclear"), false);
  assert.equal(ledger.move("a", { event: "order_unclear" }, "order_sending"), true);
  assert.equal(ledger.move("a", { event: "order_not_placed" }, "order_unclear"), true);
  assert.equal(ledger.move("nobody", { event: "order_not_placed" }, "order_unclear"), false);
});

test("ledger: a second program writing to the file stops the guard", (t) => {
  const path = scratch(t);
  const one = new Ledger(path);
  const two = new Ledger(path);
  t.after(() => (one.close(), two.close()));
  one.append({ event: "order_sending", order: "a", paise: 30000 });
  assert.throws(() => two.append({ event: "order_sending", order: "b", paise: 30000 }), /something else wrote/);
  assert.throws(() => two.append({ event: "allowed" }), /cannot be written/);
  assert.equal(two.spentToday(), 0); // and so it never sent anything
  one.append({ event: "order_placed", order: "a" });
  assert.equal(checkLedger(readFileSync(path, "utf8")).length, 2);
});
