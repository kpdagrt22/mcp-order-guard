import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Approvals, type Approval } from "./approvals.ts";
import { list, mapWords, obj, text, type Obj } from "./json.ts";
import { orderRef, payRef, type Entry, type Ledger, type Order } from "./ledger.ts";
import { aroundLinks, isLinkField, paymentLinks, safeLink, trimLink, upiAmount, withoutLinks } from "./links.ts";
import { parseMoney, showMoney, type Paise } from "./money.ts";
import { forAgent } from "./privacy.ts";
import { cartHash, clean, readFoodCart, readInstamartCart, Refusal, type Cart, type Proposal, type Shop } from "./shops.ts";
import { readTool, SwiggyError, type Swiggy } from "./swiggy.ts";

export interface Settings {
  perOrder: Paise;
  perDay: Paise;
  /** Allowed ways to pay: "Cash", "UPI" or "SwiggyPay". */
  payments: string[];
  approvalMs: number;
  /** How long an order call stays open while the person decides. */
  waitMs: number;
  orderTimeoutMs: number;
  /** Pause before looking for an order whose answer was lost. */
  settleMs: number;
  /** The address of the approval page, as shown to people. */
  page: string;
  /** Prints a line in the guard's terminal. */
  say: (line: string) => void;
  now: () => number;
}

export const DEFAULTS = {
  perOrder: 50_000,
  perDay: 100_000,
  payments: ["Cash", "UPI"],
  approvalMs: 5 * 60_000,
  waitMs: 45_000,
  orderTimeoutMs: 45_000,
  settleMs: 3_000,
} satisfies Partial<Settings>;

type Result = Obj;

const answer = (message: string, guard: Obj, extra: Obj = {}): Result => ({
  isError: true,
  content: [{ type: "text", text: message }],
  structuredContent: { success: false, error: { message }, guard, ...extra },
});

const PAYMENTS = new Map([["cash", "Cash"], ["cod", "Cash"], ["upi", "UPI"], ["swiggypay", "SwiggyPay"]]);

/**
 * Only these sentences are a clear no. Each names a thing and why it cannot be ordered, because a single
 * word such as "unavailable" or "closed" may also describe a broken connection after the order was made.
 */
const CLEAR_NO = new RegExp(
  [
    /\b(?:sold out|out of stock|minimum order|insufficient (?:wallet )?balance|no store accepted)\b/,
    /\b(?:items?|dish(?:es)?|products?|restaurants?|outlets?|stores?|address(?:es)?|coupon|payment method|cash(?: on delivery)?)(?: is| are)?(?: currently| now| temporarily)*(?: closed| unavailable| unserviceable| (?:not|no longer) (?:available|serviceable|supported|accepting (?:new )?orders))\b/,
    /\bcart (?:value |total |amount )?(?:exceeds|is below)\b/,
    /\b(?:invalid|missing) (?:address|payment ?method|intentApp)/,
  ]
    .map((part) => part.source)
    .join("|"),
  "i",
);
/** Any of these leaves room for an order that exists, whatever else the text says. */
const UNSURE = /timed?[ -]?out|went wrong|refund|order (?:is|was|has been) (?:placed|created|confirmed)|\b(?:deadline|internal|server|service|gateway|upstream|unexpected|unknown|network|connection|processing|pending)\b/i;
const clearNo = (reason: string) => CLEAR_NO.test(reason) && !UNSURE.test(reason);

const KEPT_BACK = "[payment link kept back by the order guard]";
const CART_DOUBT_MS = 60_000;
const MAX_NOTE = 300;

export class Guard {
  readonly settings: Settings;
  readonly swiggy: Swiggy;
  readonly ledger: Ledger;
  readonly approvals: Approvals;
  readonly #addresses = new Map<string, string>();
  /** Stand-ins for payment ids that the agent may not have yet, and the real ids. */
  readonly #standIns = new Map<string, string>();
  /** Every payment link that came with an order, and that order. */
  readonly #links = new Map<string, string>();
  readonly #cartDoubt = new Map<string, number>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(swiggy: Swiggy, ledger: Ledger, settings: Settings) {
    this.swiggy = swiggy;
    this.ledger = ledger;
    this.settings = settings;
    this.approvals = new Approvals(settings.approvalMs, settings.now);
  }

  /** Handles one tool call from the agent. `gone` fires when the agent hangs up. */
  async call(shop: Shop, tool: string, args: Obj, gone: AbortSignal, protocol?: string): Promise<Result> {
    return forAgent(this.#keepBack(await this.#call(shop, tool, args, gone, protocol)));
  }

  /**
   * Every answer to the agent passes here, also errors and order lists. A payment link stays only if it
   * came with an order whose amount the person accepted, or asks for exactly that amount. While an amount
   * is not accepted, a stand-in replaces the payment's id, because the id could lead to the payment page.
   */
  #keepBack(result: Result): Result {
    const orders = this.ledger.orders("order_waiting_for_payment", "order_not_placed", "order_placed");
    const held = orders.filter((order) => order.withheld);
    const refs = new Set(held.map((order) => order.payRef).filter(Boolean));
    const accepted = new Set<Paise | undefined>(orders.filter((order) => order.state === "order_waiting_for_payment" && !order.withheld).map((order) => order.amount));
    const heldLinks = [...this.#links].filter(([, id]) => held.some((order) => order.id === id)).map(([link]) => link);

    const checkLink = (link: string) => {
      const known = trimLink(link);
      return (this.#links.has(known) ? !heldLinks.includes(known) : accepted.has(upiAmount(link))) ? link : KEPT_BACK;
    };
    const checkId = (id: string) => (refs.has(payRef(id)) ? this.#standIn(id) : id);
    return mapWords(result, (words, key) => {
      if (isLinkField(key)) return checkLink(words);
      const safe = aroundLinks(heldLinks.reduce((all, link) => all.replaceAll(link, KEPT_BACK), words), checkLink, (rest) => rest);
      if (refs.size === 0) return safe;
      return checkId(safe) === safe ? safe.replace(/[\w-]+/g, checkId) : checkId(safe);
    }) as Result;
  }

  #standIn(paasId: string): string {
    const known = [...this.#standIns].find(([, real]) => real === paasId);
    if (known) return known[0];
    const standIn = "guard_" + randomBytes(8).toString("hex");
    this.#standIns.set(standIn, paasId);
    return standIn;
  }

  async #call(shop: Shop, tool: string, args: Obj, gone: AbortSignal, protocol?: string): Promise<Result> {
    const about = { server: shop.path, tool: shop.tools.has(tool) ? tool : "unlisted" };
    try {
      const kind = shop.tools.get(tool);
      if (!kind) throw new Refusal("tool_not_allowed", `The order guard does not allow the tool "${clean(tool, 60)}".`);
      if (kind === "order") return await this.#order(shop, args, gone);
      const run = async () => {
        if (kind === "cart") await this.#beforeCartChange(shop, tool, args);
        const payment = kind === "payment" || kind === "confirm" ? this.#findPayment(shop, kind, args) : undefined;
        this.ledger.append({ event: "allowed", ...about });
        const send = () => this.swiggy.rpc(shop.path, "tools/call", { name: tool, arguments: payment?.args ?? args }, protocol ? { protocol } : {});
        const result = await (kind === "cart" ? this.#changeCart(shop, send) : send());
        if (payment) this.#afterPayment(payment.order, kind, readTool(result).data);
        return result;
      };
      return await (kind === "read" ? run() : this.#oneAtATime(run));
    } catch (error) {
      return this.#explain(error, about);
    }
  }

  #explain(error: unknown, about: { server: string; tool: string }): Result {
    if (error instanceof Refusal) {
      this.ledger.append({ event: "refused", ...about, reason: error.reason });
      return answer(error.message, { status: "refused", reason: error.reason });
    }
    if (error instanceof SwiggyError) {
      const help = error.kind === "signed_out" ? ` Ask the person to open ${this.settings.page} and sign in.` : "";
      return answer(error.message + help, { status: "swiggy_error", reason: error.kind });
    }
    throw error;
  }

  /** Cart changes and orders never overlap, so a cart cannot change while it is being ordered. */
  #oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #tool(shop: Shop, name: string, args: Obj): Promise<Obj> {
    const { data, error } = readTool(await this.swiggy.rpc(shop.path, "tools/call", { name, arguments: args }));
    if (error !== undefined) throw new Refusal("swiggy_said_no", `Swiggy could not answer ${name}: ${quote(error)}`);
    return data;
  }

  async #cart(shop: Shop, addressId: string): Promise<Cart> {
    return shop.path === "food"
      ? readFoodCart(await this.#tool(shop, "get_food_cart", { addressId }), addressId)
      : readInstamartCart(await this.#tool(shop, "get_cart", {}), addressId);
  }

  /** The saved address in words. Without them a person cannot tell where the order goes. */
  async address(shop: Shop, id: string): Promise<string> {
    for (let page = 1; !this.#addresses.has(id) && page <= 10; page++) {
      const data = await this.#tool(shop, "get_addresses", { page });
      for (const saved of list(data["addresses"])) {
        const label = clean(saved["addressTag"] || saved["addressCategory"], 40);
        this.#addresses.set(text(saved["id"]), [label, clean(saved["addressLine"], 300)].filter(Boolean).join(": "));
      }
      if (obj(data["pagination"])["hasMore"] !== true) break;
    }
    const words = this.#addresses.get(id);
    if (!words) throw new Refusal("unknown_address", "This address is not in the person's saved addresses.");
    return words;
  }

  savedAddress(id: string): string {
    return this.#addresses.get(id) ?? "";
  }

  // ---- Cart changes ----

  /** Swiggy silently empties the cart when the restaurant changes. The guard stops that first. */
  async #beforeCartChange(shop: Shop, tool: string, args: Obj): Promise<void> {
    if (tool !== "update_food_cart") return;
    const addressId = text(args["addressId"]);
    if (!addressId) throw new Refusal("address_missing", "Pass addressId, so that the order guard can check the current cart first.");
    const cart = readFoodCart(await this.#tool(shop, "get_food_cart", { addressId }), addressId);
    if (cart.items.length === 0 || !cart.restaurantId || cart.restaurantId === text(args["restaurantId"])) return;
    const items = cart.items.map((item) => `${item.quantity} × ${item.name}`).join(", ");
    throw new Refusal(
      "would_empty_cart",
      `Nothing was changed. The cart already holds ${items} from ${cart.restaurant || "another restaurant"}, and this call would delete that. Ask the person. If they agree, call flush_food_cart and then repeat this call.`,
    );
  }

  /** A cart change without a clear answer may still arrive later, so orders wait and approvals end. */
  async #changeCart(shop: Shop, send: () => Promise<Result>): Promise<Result> {
    const doubt = () => {
      this.approvals.withdraw(shop.path);
      this.#cartDoubt.set(shop.path, this.settings.now() + CART_DOUBT_MS);
    };
    try {
      const result = await send();
      const { error } = readTool(result);
      if (error !== undefined && !clearNo(error) && (UNSURE.test(error) || /temporar|try again/i.test(error))) doubt();
      return result;
    } catch (error) {
      if (error instanceof SwiggyError && !error.turnedAway && error.kind !== "rejected") doubt();
      throw error;
    }
  }

  // ---- Orders ----

  async #order(shop: Shop, args: Obj, gone: AbortSignal): Promise<Result> {
    const timeUp = AbortSignal.any([gone, AbortSignal.timeout(Math.max(1, this.settings.waitMs))]);
    for (;;) {
      const outcome = await this.#oneAtATime(() => this.#tryOrder(shop, args, gone));
      if (!("ask" in outcome)) return outcome.result;
      if (!timeUp.aborted) {
        await Promise.race([outcome.ask.answered, new Promise((done) => timeUp.addEventListener("abort", done, { once: true }))]);
      }
      if (outcome.ask.state === "waiting" || gone.aborted) return this.#held(shop, outcome.ask);
      if (outcome.ask.state === "replaced") throw new Refusal("replaced", "Nothing is ordered. The cart changed or a newer order took the place of this one.");
    }
  }

  async #tryOrder(shop: Shop, args: Obj, gone: AbortSignal): Promise<{ result: Result } | { ask: Approval }> {
    if (this.ledger.orders("order_unclear").length > 0) {
      throw new Refusal(
        "earlier_order_unclear",
        `An earlier order has no clear answer, so it may have been placed. No new order is sent until the person checks the Swiggy app and answers at ${this.settings.page}`,
      );
    }
    if ((this.#cartDoubt.get(shop.path) ?? 0) > this.settings.now()) {
      throw new Refusal("cart_unclear", "The last cart change had no clear answer and may still arrive. Wait one minute, read the cart again, and then order.");
    }
    const proposal = await this.#propose(shop, args);
    this.#checkBudget(proposal.cart.total);

    const approval = this.approvals.find(proposal);
    if (approval?.state === "declined") {
      throw new Refusal("declined", "The person said no to this order. Do not ask again. Ask them what they would like to change.");
    }
    if (approval?.state !== "approved") return { ask: approval ?? (await this.#ask(shop, proposal)) };

    // Approved. Look once more, because a price can change and time can run out.
    const known = await this.#orderList(shop, proposal.cart.addressId);
    const latest = await this.#propose(shop, args);
    if (this.approvals.find(latest) !== approval) {
      return { ask: await this.#ask(shop, latest, ["The cart or its price changed after you approved it, or the time was up. Please look again."]) };
    }
    if (gone.aborted) return { ask: approval };
    this.approvals.use(approval);
    return { result: await this.#send(shop, proposal, known) };
  }

  async #propose(shop: Shop, args: Obj): Promise<Proposal> {
    for (const [name, value] of Object.entries(args)) {
      const type = shop.orderArguments.get(name);
      if (!type) throw new Refusal("unknown_argument", `The order guard does not know the argument "${clean(name, 60)}", so it cannot show the person what it does.`);
      if (typeof value !== type) throw new Refusal("bad_argument", `${name} must be a ${type}.`);
    }
    const addressId = text(args["addressId"]);
    if (!addressId) throw new Refusal("address_missing", "Pass the addressId that the person chose.");
    const cart = await this.#cart(shop, addressId);
    if (cart.items.length === 0) throw new Refusal("cart_empty", "The cart is empty.");
    await this.address(shop, addressId);
    const note = clean(args["noteToRestaurant"], Infinity);
    if (note.length > MAX_NOTE) throw new Refusal("bad_argument", `noteToRestaurant can have at most ${MAX_NOTE} characters.`);
    const duplicate = args["confirmDuplicate"] === true;
    const { words, ...payment } = this.#payment(args);
    // Swiggy gets this, never the agent's own arguments. So nothing is sent that the person did not see.
    const order = { addressId, ...payment, ...(note ? { noteToRestaurant: note } : {}), ...(duplicate ? { confirmDuplicate: true } : {}) };
    return { cart, args: order, payment: words, note, duplicate };
  }

  #payment(args: Obj): { words: string; paymentMethod: string; intentApp?: string; generateUPIQR?: true } {
    const given = text(args["paymentMethod"]);
    const method = PAYMENTS.get(given.toLowerCase());
    const allowed = this.settings.payments.join(" or ");
    if (!method) throw new Refusal("payment_missing", `Pass paymentMethod. Allowed here: ${allowed}. Ask the person which one they want.`);
    if (!this.settings.payments.includes(method)) throw new Refusal("payment_not_allowed", `Paying with ${method} is not allowed here. Allowed: ${allowed}.`);
    const app = text(args["intentApp"]);
    const qr = args["generateUPIQR"] === true;
    if (method !== "UPI" && (app || qr)) throw new Refusal("bad_argument", "intentApp and generateUPIQR only go with UPI.");
    if (app && qr) throw new Refusal("bad_argument", "Pass intentApp or generateUPIQR, not both.");
    if (!/^[\w.:/+-]{0,60}$/.test(app)) throw new Refusal("bad_argument", "intentApp must be copied exactly from get_payment_options.");
    if (qr) return { words: "UPI, by scanning a QR code", paymentMethod: method, generateUPIQR: true };
    if (app) return { words: `UPI, with the app ${app}`, paymentMethod: method, intentApp: app };
    return { words: { Cash: "Cash on delivery", UPI: "UPI", SwiggyPay: "Swiggy Money, taken from your wallet at once" }[method]!, paymentMethod: method };
  }

  #checkBudget(total: Paise): void {
    const { perOrder, perDay } = this.settings;
    if (total > perOrder) {
      throw new Refusal("over_order_limit", `This cart costs ${showMoney(total)}. The limit for one order is ${showMoney(perOrder)}. Only the person can change that limit. Suggest a smaller cart.`);
    }
    const left = Math.max(0, perDay - this.ledger.spentToday());
    if (total > left) {
      throw new Refusal("over_day_limit", `This cart costs ${showMoney(total)}, but only ${showMoney(left)} of today's budget of ${showMoney(perDay)} is left.`);
    }
  }

  async #ask(shop: Shop, proposal: Proposal, notes: string[] = []): Promise<Approval> {
    const { cart } = proposal;
    this.#checkBudget(cart.total);
    const all = [...notes, ...cart.notes];
    const dayAgo = this.settings.now() - 24 * 60 * 60_000;
    const same = this.ledger.orders("order_placed", "order_waiting_for_payment").findLast((o) => o.cart === cartHash(cart) && o.sentAt > dayAgo);
    if (same) all.push(`You already ordered exactly these items ${ago(this.settings.now() - same.sentAt)}.`);
    if (proposal.duplicate) all.push("Swiggy may have flagged this as a duplicate. The agent asks to order it anyway.");
    const approval = this.approvals.ask(proposal, all);
    this.ledger.append({ event: "held", server: shop.path, tool: shop.orderTool, paise: cart.total, cart: cartHash(cart) });
    this.settings.say(`Approval needed: ${showMoney(cart.total)}, ${cart.restaurant || shop.name}. Open ${this.settings.page}`);
    return approval;
  }

  #held(shop: Shop, approval: Approval): Result {
    const { cart, payment } = approval.proposal;
    return answer(
      `Nothing is ordered yet. The person must approve this order themselves: ${showMoney(cart.total)}, ${cart.items.length} item(s)${cart.restaurant ? ` from ${cart.restaurant}` : ""}, ${payment}. ` +
        `Ask them to open ${this.settings.page} and approve it. When they say it is done, call ${shop.orderTool} again with the same arguments. Do not change the cart, or it needs a new approval.`,
      { status: "approval_needed", page: this.settings.page, total: cart.total / 100, expires: new Date(approval.expires).toISOString() },
    );
  }

  /** Recent orders with their totals, to recognise a new one if Swiggy's answer gets lost. */
  async #orderList(shop: Shop, addressId: string): Promise<Map<string, Paise | undefined> | undefined> {
    try {
      const args = shop.path === "food" ? { addressId, orderCount: 15 } : { count: 20 };
      const data = await this.#tool(shop, shop.historyTool, args);
      if (!Array.isArray(data["orders"])) return undefined;
      return new Map(list(data["orders"]).map((order) => [text(order["orderId"]), parseMoney(order["orderTotal"] ?? order["totalAmount"])]));
    } catch {
      return undefined;
    }
  }

  async #send(shop: Shop, proposal: Proposal, known: Map<string, Paise | undefined> | undefined): Promise<Result> {
    const { cart } = proposal;
    const upi = proposal.args["paymentMethod"] === "UPI";
    const order = randomBytes(8).toString("hex");
    // Written to disk before the order leaves. If this fails, nothing is sent.
    this.ledger.append({ event: "order_sending", server: shop.path, tool: shop.orderTool, order, paise: cart.total, cart: cartHash(cart) });
    const move = (entry: Pick<Entry, "reason" | "paise" | "orderRef"> & { event: "order_placed" | "order_not_placed" | "order_unclear" | "order_waiting_for_payment" }) =>
      this.ledger.move(order, entry, "order_sending");

    // From here on the agent hanging up changes nothing: the guard needs the answer.
    let failure: string;
    let certain = false;
    try {
      const result = await this.swiggy.rpc(shop.path, "tools/call", { name: shop.orderTool, arguments: proposal.args }, { timeoutMs: this.settings.orderTimeoutMs });
      const { data, error } = readTool(result);
      const orders = list(data["orders"]);
      const links = paymentLinks(result);
      const someId = text(data["orderId"]) || text(data["paasId"]) || text(orders[0]?.["orderId"]);
      if (error === undefined && (links.upi.length > 0 || (upi && someId))) {
        for (const link of [...links.upi, ...links.bridge]) this.#links.set(trimLink(link), order);
        const amounts = links.upi.map(upiAmount);
        const asked = amounts.length === 0 || amounts.includes(undefined) ? undefined : Math.max(...(amounts as Paise[]));
        return this.#awaitPayment(shop, proposal, order, data, asked, result);
      }
      const placed = !upi && (orders.length > 0 ? data["successCount"] !== 0 : data["normalizedStatus"] === "success" || (someId !== "" && !/pending|fail/i.test(text(data["status"]))));
      if (error === undefined && placed) {
        const charged = parseMoney(data["totalAmount"] ?? data["cartTotal"]) ?? cart.total;
        const id = text(data["orderId"]);
        const more = charged > cart.total;
        move({ event: "order_placed", paise: Math.max(charged, cart.total), ...(id ? { orderRef: orderRef(id) } : {}), ...(more ? { reason: "charged_more_than_approved" } : {}) });
        this.settings.say(`Ordered: ${showMoney(charged)}, ${cart.restaurant || shop.name}.`);
        return more ? withNote(result, chargedMore(cart.total, charged)) : result;
      }
      const reason = error ?? (data["successCount"] === 0 ? text(orders[0]?.["error"]) || "no store accepted it" : undefined);
      failure = quote(reason) || "The answer does not say whether the order was placed.";
      certain = reason !== undefined && clearNo(reason);
    } catch (error) {
      if (!(error instanceof SwiggyError)) throw error;
      failure = error.message;
      if (error.turnedAway) {
        move({ event: "order_not_placed", reason: error.kind });
        throw error;
      }
    }

    // Swiggy does not recognise a repeated order, so the guard never repeats one. It looks instead.
    await sleep(this.settings.settleMs);
    const current = known && (await this.#orderList(shop, cart.addressId));
    const fresh = current && [...current].find(([id]) => !known.has(id));
    if (fresh) {
      const [id, listed] = fresh;
      const charged = Math.max(listed ?? 0, cart.total);
      const more = charged > cart.total;
      const found = (rest: string) =>
        answer(`The order was placed, although Swiggy's answer was lost (${failure}). It is in the order list as ${clean(id)}. Do not order again. ${rest}`.trim(), { status: "placed_answer_lost" }, { orderId: id });
      if (upi) return this.#awaitPayment(shop, proposal, order, { orderId: id }, listed, found("Its UPI payment may still be open, so ask the person to look in the Swiggy app."));
      move({ event: "order_placed", paise: charged, orderRef: orderRef(id), reason: more ? "charged_more_than_approved" : "found_in_order_list" });
      this.settings.say(`Ordered: ${showMoney(charged)}. Swiggy's answer was lost, but the order is in the list.`);
      return found(more ? chargedMore(cart.total, charged) : "");
    }
    if (certain && current) {
      move({ event: "order_not_placed", reason: "swiggy_said_no" });
      return answer(`Swiggy did not place the order: ${failure}`, { status: "not_placed" });
    }
    move({ event: "order_unclear", reason: "no_clear_answer" });
    this.settings.say(`An order of ${showMoney(cart.total)} has no clear answer. Check the Swiggy app, then open ${this.settings.page}`);
    return answer(
      `It is not clear whether the order was placed: ${failure} Do not order again. Ask the person to check the Swiggy app and then answer at ${this.settings.page}`,
      { status: "unclear", page: this.settings.page },
    );
  }

  // ---- UPI payments ----

  /** Passes the answer on only if the payment asks for the approved amount or less. */
  #awaitPayment(shop: Shop, proposal: Proposal, order: string, data: Obj, asked: Paise | undefined, result: Result): Result {
    const approved = proposal.cart.total;
    const id = text(data["orderId"]) || text(list(data["orders"])[0]?.["orderId"]);
    const paasId = text(data["paasId"]) || text(list(data["orders"])[0]?.["paasId"]);
    this.ledger.move(
      order,
      { event: "order_waiting_for_payment", paise: Math.max(approved, asked ?? 0), ...(id ? { orderRef: orderRef(id) } : {}), ...(paasId ? { payRef: payRef(paasId) } : {}) },
      "order_sending",
    );
    if (asked !== undefined && asked <= approved) {
      this.settings.say(`Waiting for the UPI payment of ${showMoney(asked)}.`);
      return result;
    }

    const link = safeLink(text(data["bridgeUrl"]), this.swiggy.base);
    this.approvals.ask(proposal, [], { order, approved, asked, link });
    this.ledger.append({ event: "payment_link_withheld", server: shop.path, tool: shop.orderTool, order, ...(asked === undefined ? {} : { paise: asked }) });
    const amount = asked === undefined ? "an amount that the guard cannot read" : showMoney(asked);
    this.settings.say(`Payment stopped: you approved ${showMoney(approved)}, the payment asks for ${amount}. Open ${this.settings.page}`);
    const keep = ["orderId", "addressId", "cartId", "lat", "lng", "status", "pollingIntervalInMs"];
    return answer(
      `Nothing is paid. The person approved ${showMoney(approved)}, but the payment asks for ${amount}. The guard kept the payment link back. The person decides at ${this.settings.page}`,
      { status: "payment_link_withheld", page: this.settings.page, approved: approved / 100, ...(asked === undefined ? {} : { asked: asked / 100 }) },
      { ...Object.fromEntries(keep.filter((key) => key in data).map((key) => [key, data[key]])), ...(paasId ? { paasId: this.#standIn(paasId) } : {}) },
    );
  }

  /** Finds the order that a payment call is about. Every id in the call must belong to that one order. */
  #findPayment(shop: Shop, kind: "payment" | "confirm", args: Obj): { order: Order; args: Obj } {
    for (const name of ["orderId", "paasId"]) {
      // A list or an object would be passed on without having been compared with anything.
      if (args[name] !== undefined && args[name] !== "" && !text(args[name])) throw new Refusal("bad_argument", `${name} must be a text.`);
    }
    const id = text(args["orderId"]);
    const given = text(args["paasId"]);
    const paasId = this.#standIns.get(given) ?? given;
    const order = this.ledger
      .orders("order_waiting_for_payment", "order_placed")
      .find((o) => o.server === shop.path && (id ? o.ref === orderRef(id) : o.payRef === payRef(paasId)));
    if (!order || (!id && (!paasId || kind === "confirm")) || (paasId && order.payRef !== payRef(paasId))) {
      throw new Refusal("not_our_order", "These ids do not belong to one order that was sent through the order guard.");
    }
    if (order.withheld) {
      throw new Refusal("payment_not_accepted", `The person has not accepted the amount of this payment. They decide at ${this.settings.page}`);
    }
    return { order, args: paasId ? { ...args, paasId } : args };
  }

  #afterPayment(order: Order, kind: string, data: Obj): void {
    const about = text(data["orderId"]);
    if (about && order.ref !== orderRef(about)) return;
    if (kind === "confirm" ? data["result"] === "success" : data["confirmed"] === true) {
      this.ledger.move(order.id, { event: "order_placed" }, "order_waiting_for_payment");
    } else if (data["isTerminalFailure"] === true && data["isTerminalSuccess"] !== true) {
      // Only this field says that no money moved. A failed confirmation may follow a payment that worked,
      // so that order keeps waiting, and the person can settle it on the page.
      this.ledger.move(order.id, { event: "order_not_placed", reason: "payment_failed" }, "order_waiting_for_payment");
    }
  }

  // ---- The person's answers. The page checks the code before it calls these. ----

  decide(id: string, yes: boolean): Approval | undefined {
    const open = this.approvals.waiting().find((a) => a.id === id);
    if (yes && open?.payment && !this.affordable(open)) return undefined;
    const approval = this.approvals.answer(id, yes);
    if (!approval) return undefined;
    const { cart } = approval.proposal;
    this.ledger.append({ event: yes ? "approved" : "declined", server: cart.shop, paise: approval.payment?.asked ?? cart.total, ...(approval.payment ? { order: approval.payment.order } : {}) });
    if (approval.payment && !yes) {
      this.ledger.move(approval.payment.order, { event: "order_not_placed", reason: "person_did_not_pay" }, "order_waiting_for_payment");
    }
    return approval;
  }

  /** Whether a higher payment still fits. The order already counts in today's total. */
  affordable(approval: Approval): boolean {
    const asked = approval.payment?.asked;
    return asked !== undefined && asked <= this.settings.perOrder && this.ledger.spentToday() <= this.settings.perDay;
  }

  /** The person looked in the Swiggy app and says what happened to an order. */
  settle(order: string, placed: boolean): boolean {
    return this.ledger.move(order, { event: placed ? "order_placed" : "order_not_placed", reason: "person_checked" }, "order_unclear", "order_waiting_for_payment");
  }

  openOrders(): Order[] {
    return this.ledger.orders("order_unclear", "order_waiting_for_payment");
  }
}

const ago = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute ago";
  return minutes < 90 ? `${minutes} minute${minutes === 1 ? "" : "s"} ago` : `${Math.round(minutes / 60)} hours ago`;
};

/** Swiggy's words, for use in a sentence of the guard. */
const quote = (words: unknown): string => clean(withoutLinks(text(words)), 300);

const chargedMore = (approved: Paise, charged: Paise) => `The person approved ${showMoney(approved)}, but Swiggy reports ${showMoney(charged)}. Tell them now.`;

const withNote = (result: Result, note: string): Result => ({
  ...result,
  content: [{ type: "text", text: `Order guard: ${note}` }, ...(Array.isArray(result["content"]) ? result["content"] : [])],
});
