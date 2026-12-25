import { createHash } from "node:crypto";
import { isObj, list, obj, text, type Obj } from "./json.ts";
import { parseMoney, showMoney, type Paise } from "./money.ts";

/**
 * What the guard does with a tool.
 * read: passes. cart: passes, one at a time. order: held for a person.
 * payment: passes, and its answer updates the ledger. confirm: only for an order the guard sent.
 * A tool that is not listed is hidden and refused, also when Swiggy adds it later.
 */
export type ToolKind = "read" | "cart" | "order" | "payment" | "confirm";

export interface Shop {
  path: "food" | "im";
  name: string;
  attribution: string;
  tools: ReadonlyMap<string, ToolKind>;
  orderTool: string;
  historyTool: string;
  /** Arguments an order may carry. An unknown one could change the price or the meaning. */
  orderArguments: ReadonlyMap<string, "string" | "boolean">;
}

const tools = (kinds: Partial<Record<ToolKind, string>>) =>
  new Map(Object.entries(kinds).flatMap(([kind, names]) => names.split(" ").map((name) => [name, kind as ToolKind] as const)));

const orderArguments = (extra: [string, "string" | "boolean"]) =>
  new Map<string, "string" | "boolean">([["addressId", "string"], ["paymentMethod", "string"], ["intentApp", "string"], ["generateUPIQR", "boolean"], extra]);

export const FOOD: Shop = {
  path: "food",
  name: "Swiggy Food",
  attribution: "Powered by Swiggy",
  tools: tools({
    read: "get_addresses search_restaurants get_restaurant_menu search_menu get_food_cart fetch_food_coupons get_payment_options get_food_orders get_food_order_details get_food_delivery_status track_food_order report_error",
    cart: "update_food_cart flush_food_cart apply_food_coupon",
    order: "place_food_order",
    payment: "check_payment_status",
    confirm: "confirm_order",
  }),
  orderTool: "place_food_order",
  historyTool: "get_food_orders",
  orderArguments: orderArguments(["noteToRestaurant", "string"]),
};

export const INSTAMART: Shop = {
  path: "im",
  name: "Instamart",
  attribution: "Powered by Instamart",
  tools: tools({
    read: "get_addresses search_products your_go_to_items get_cart get_payment_options get_orders track_order get_delivery_status report_error",
    cart: "update_cart clear_cart",
    order: "checkout",
    payment: "check_payment_status",
    confirm: "confirm_order",
  }),
  orderTool: "checkout",
  historyTool: "get_orders",
  orderArguments: orderArguments(["confirmDuplicate", "boolean"]),
};

export const SHOPS: readonly Shop[] = [FOOD, INSTAMART];

export interface Item {
  id: string;
  name: string;
  options: string[];
  quantity: string;
  price: string;
}

export interface Cart {
  shop: string;
  addressId: string;
  restaurantId: string;
  restaurant: string;
  items: Item[];
  /** Swiggy's own list of charges and discounts, to explain the total. */
  charges: { label: string; value: string }[];
  total: Paise;
  /** Things the person should know before deciding. */
  notes: string[];
}

/** A cart plus how it will be ordered: exactly what a person approves, and exactly what is sent. */
export interface Proposal {
  cart: Cart;
  /** The order call itself, written by the guard from checked values. */
  args: Obj;
  payment: string;
  note: string;
  duplicate: boolean;
}

/** A reason to stop, in words that are meant for the agent and the person. */
export class Refusal extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

// Control characters and everything that Unicode shows as nothing. Of the two joiners that Indian
// scripts need, one at a time stays, and only in front of a letter or an emoji.
const HIDDEN = /(?:[\p{Cc}\p{Zl}\p{Zp}\u{2800}[\p{Default_Ignorable_Code_Point}--[\u{200C}\u{200D}]]]|[\u{200C}\u{200D}](?![\p{L}\p{M}\p{Extended_Pictographic}]))+/gv;

/** Text from Swiggy or the agent, without characters that can hide or reorder what a person sees. */
export const clean = (value: unknown, max = 140): string => {
  const plain = text(value).replace(HIDDEN, " ").replace(/\s+/g, " ").trim();
  return [...plain].length > max ? [...plain].slice(0, max).join("") + "…" : plain;
};

const byId = (a: Item, b: Item) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

function foodItem(raw: Obj): Item {
  const option = (choice: Obj) => {
    const count = text(choice["quantity"]);
    return clean(choice["name"] ?? choice["variation_id"] ?? choice["variationId"] ?? choice["id"]) + (count && count !== "1" ? ` × ${count}` : "");
  };
  const price = parseMoney(raw["total"] ?? raw["final_price"] ?? raw["subtotal"]);
  return {
    id: text(raw["menu_item_id"]),
    name: clean(raw["name"]) || "Item without a name",
    options: [...list(raw["variants"]), ...list(raw["addons"])].map(option),
    quantity: clean(raw["quantity"]) || "?",
    price: price === undefined ? "" : showMoney(price),
  };
}

/** Reads get_food_cart. The cart sits in `data.data` of the result, or directly in `data`. */
export function readFoodCart(data: Obj, addressId: string): Cart {
  const cart = isObj(data["data"]) ? data["data"] : data;
  const restaurant = obj(cart["restaurant"]);
  const pricing = obj(cart["pricing"]);
  const items = list(cart["items"]).map(foodItem).sort(byId);
  const total = parseMoney(pricing["to_pay"]);
  if (items.length > 0 && total === undefined) {
    throw new Refusal("total_unreadable", "The cart has no total that the guard can read, so it cannot be checked against the budget.");
  }
  const notes: string[] = [];
  const parts = [pricing["item_total"], pricing["delivery_charge"], pricing["taxes_and_charges"]].map(parseMoney);
  const discount = parseMoney(obj(cart["offers"])["coupon_discount"]) ?? 0;
  if (total !== undefined && parts.every((part) => part !== undefined)) {
    const extra = total - (parts.reduce((sum, part) => sum + part, 0) - discount);
    // Swiggy rounds the total to a whole rupee, so a small gap is normal.
    if (extra > 100) notes.push(`${showMoney(extra)} of the total is not explained by Swiggy's list of charges.`);
  }
  const [, delivery, taxes] = parts;
  const charges = [
    ...(delivery === undefined ? [] : [{ label: "Delivery", value: delivery === 0 ? "Free" : showMoney(delivery) }]),
    ...(taxes === undefined ? [] : [{ label: "Taxes and charges", value: showMoney(taxes) }]),
    ...(discount === 0 ? [] : [{ label: "Coupon", value: "−" + showMoney(discount) }]),
  ];
  return { shop: "food", addressId, restaurantId: text(restaurant["id"]), restaurant: clean(restaurant["name"]), items, charges, total: total ?? 0, notes };
}

/** Reads Instamart's get_cart. */
export function readInstamartCart(data: Obj, addressId: string): Cart {
  const bill = obj(obj(data["billBreakdown"])["toPay"]);
  const total = parseMoney(bill["value"] ?? data["cartTotalAmount"]);
  const items = list(data["items"]).map((raw): Item => {
    const price = parseMoney(raw["discountedFinalPrice"]);
    const variant = clean(raw["itemVariant"]);
    return {
      id: text(raw["spinId"]),
      name: clean(raw["itemName"]) || "Item without a name",
      options: variant ? [variant] : [],
      quantity: clean(raw["quantity"]) || "?",
      price: price === undefined ? "" : showMoney(price),
    };
  }).sort(byId);
  if (items.length > 0 && total === undefined) {
    throw new Refusal("total_unreadable", "The cart has no total that the guard can read, so it cannot be checked against the budget.");
  }
  const cartAddress = text(obj(data["selectedAddressDetails"])["id"]);
  if (cartAddress && cartAddress !== addressId) {
    throw new Refusal("address_mismatch", "The cart is priced for a different address than the one in this order. Update the cart with the right address first.");
  }
  const missing = list(data["unserviceableItems"]).map((raw) => clean(raw["itemName"]));
  const notes = missing.length > 0 ? [`Instamart cannot deliver: ${missing.join(", ")}.`] : [];
  const charges = list(obj(data["billBreakdown"])["lineItems"]).map((line) => ({ label: clean(line["label"], 60), value: clean(line["value"], 20) }));
  return { shop: "im", addressId, restaurantId: "", restaurant: "", items, charges, total: total ?? 0, notes };
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Identifies the items only, to notice the same cart being ordered again. */
export const cartHash = (cart: Cart): string => hash([cart.shop, cart.restaurantId, cart.items.map((item) => [item.id, item.options, item.quantity])]).slice(0, 16);

/** Identifies everything a person sees and approves. Any change needs a new approval. */
export const proposalHash = (proposal: Proposal): string => hash(proposal);
