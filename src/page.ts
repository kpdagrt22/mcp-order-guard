import { createHash } from "node:crypto";
import type { Approval } from "./approvals.ts";
import type { Guard } from "./guard.ts";
import type { Event, Line, Order } from "./ledger.ts";
import { showMoney } from "./money.ts";
import { SHOPS } from "./shops.ts";

class Html {
  readonly markup: string;
  constructor(markup: string) {
    this.markup = markup;
  }
}
type Part = Html | string | number | false | undefined | Part[];

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const render = (part: Part): string => {
  if (Array.isArray(part)) return part.map(render).join("");
  if (part instanceof Html) return part.markup;
  return part === undefined || part === false ? "" : escape(String(part));
};
/** Everything put into the template is escaped, unless it is itself a template. */
const html = (strings: TemplateStringsArray, ...parts: Part[]) => new Html(strings.reduce((out, chunk, i) => out + render(parts[i - 1]) + chunk));

const CSS = `
:root{color-scheme:light dark;--ink:#1c1b19;--soft:#66625b;--line:#dedad2;--paper:#f6f4ef;--card:#fff;--go:#1d5c45;--on-go:#fff;--warn:#8a3b12;--warn-bg:#fbeee3}
@media(prefers-color-scheme:dark){:root{--ink:#eeebe4;--soft:#a5a097;--line:#3a3732;--paper:#171614;--card:#211f1c;--go:#8fd3b4;--on-go:#10231b;--warn:#f0b48c;--warn-bg:#38261a}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:2rem 1rem 4rem}
header{display:flex;flex-wrap:wrap;gap:.25rem 1rem;justify-content:space-between;align-items:baseline;margin-bottom:1.25rem}
h1{font-size:1.05rem;margin:0}
h2{font-size:1.35rem;line-height:1.25;margin:0 0 .15rem}
h3{font-size:.95rem;margin:2rem 0 .25rem}
p{margin:.5rem 0}
.soft{color:var(--soft);font-size:.9rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.25rem;margin-bottom:1rem}
table{width:100%;border-collapse:collapse;margin:1rem 0 .5rem}
td{padding:.35rem 0;vertical-align:top;overflow-wrap:anywhere}
td:last-child{text-align:right;white-space:nowrap;padding-left:1rem;font-variant-numeric:tabular-nums}
.total td{border-top:1px solid var(--line);padding-top:.7rem;font-size:1.35rem;font-weight:650}
dl{display:grid;grid-template-columns:auto 1fr;gap:.35rem 1rem;margin:.75rem 0}
dt{color:var(--soft)}dd{margin:0;overflow-wrap:anywhere}
.note{background:var(--warn-bg);color:var(--warn);border-radius:8px;padding:.6rem .8rem;margin:.75rem 0}
form{margin:1rem 0 0}
form .soft{margin:0 0 1rem}
label{display:block;font-weight:600}
input{font:inherit;font-size:1.25rem;letter-spacing:.12em;text-transform:uppercase;width:12rem;padding:.5rem .7rem;margin:.35rem 0 .1rem;color:inherit;background:var(--paper);border:1px solid var(--soft);border-radius:8px}
.row{display:flex;flex-wrap:wrap;gap:.6rem}
button,.button{font:inherit;font-weight:600;padding:.65rem 1.1rem;border-radius:8px;border:1px solid var(--soft);background:none;color:inherit;cursor:pointer;text-decoration:none}
.go{background:var(--go);border-color:var(--go);color:var(--on-go)}
:focus-visible{outline:3px solid var(--go);outline-offset:2px}
ul{list-style:none;padding:0;margin:0}
li{display:flex;gap:1rem;justify-content:space-between;border-top:1px solid var(--line);padding:.5rem 0;font-size:.9rem}
li span:last-child{white-space:nowrap;color:var(--soft);font-variant-numeric:tabular-nums}
`;

/** No scripts, no other sites. Forms may lead to Swiggy, because that is how a person signs in. */
export const pageHeaders = (swiggy: string): Record<string, string> => ({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(CSS).digest("base64")}'; form-action 'self' ${swiggy}; frame-ancestors 'none'; base-uri 'none'`,
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
});

const shopOf = (path: string) => SHOPS.find((shop) => shop.path === path);
const time = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

const codeField = (id: string) => html`<label for="${id}">Guard code</label>
<input id="${id}" name="code" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" required aria-describedby="${id}-help">
<p class="soft" id="${id}-help">Eight letters and digits, shown in the guard's own terminal window. Never give it to the agent.</p>`;

const minutesLeft = (approval: Approval, now: number) => Math.max(1, Math.ceil((approval.expires - now) / 60_000));

function orderCard(approval: Approval, address: string, now: number): Html {
  const { cart, payment, note } = approval.proposal;
  const shop = shopOf(cart.shop);
  return html`<section class="card">
<h2>${cart.restaurant || shop?.name}</h2>
<p class="soft">${shop?.name} · ${shop?.attribution} · answer within ${minutesLeft(approval, now)} min</p>
<table>${cart.items.map((item) => html`<tr><td>${item.quantity} × ${item.name}${item.options.length > 0 && html`<br><span class="soft">${item.options.join(", ")}</span>`}</td><td>${item.price}</td></tr>`)}${cart.charges.map((charge) => html`<tr class="soft"><td>${charge.label}</td><td>${charge.value}</td></tr>`)}
<tr class="total"><td>Total to pay</td><td>${showMoney(cart.total)}</td></tr></table>
<dl><dt>Deliver to</dt><dd>${address}</dd><dt>Pay with</dt><dd>${payment}</dd>${note && html`<dt>Note to restaurant</dt><dd>${note}</dd>`}</dl>
${approval.notes.map((text) => html`<p class="note">${text}</p>`)}
<form method="post" action="/approve"><input type="hidden" name="id" value="${approval.id}">${codeField("c" + approval.id)}
<div class="row"><button class="go" name="answer" value="yes">Approve ${showMoney(cart.total)}</button><button name="answer" value="no" formnovalidate>Do not order</button></div></form>
</section>`;
}

function paymentCard(approval: Approval, affordable: boolean): Html {
  const { approved, asked } = approval.payment!;
  const { cart } = approval.proposal;
  return html`<section class="card">
<h2>The payment asks for a different amount</h2>
<p class="soft">${cart.restaurant || shopOf(cart.shop)?.name} · ${shopOf(cart.shop)?.attribution}</p>
<table><tr><td>You approved</td><td>${showMoney(approved)}</td></tr><tr class="total"><td>The UPI link asks for</td><td>${asked === undefined ? "unknown" : showMoney(asked)}</td></tr></table>
<p>Nothing is paid yet. ${affordable ? "Swiggy may have added a delivery fee after the cart was shown." : asked === undefined ? "The guard cannot read the amount, so it does not open this payment." : "This is over your limit, so the guard does not open this payment."}</p>
<form method="post" action="/approve"><input type="hidden" name="id" value="${approval.id}">${codeField("c" + approval.id)}
<div class="row">${affordable && html`<button class="go" name="answer" value="yes">Accept ${showMoney(asked!)} and show the link</button>`}<button name="answer" value="no">Do not pay</button></div></form>
</section>`;
}

function openOrderCard(order: Order): Html {
  const unclear = order.state === "order_unclear";
  return html`<section class="card">
<h2>${unclear ? "Was this order placed?" : "Waiting for payment"}</h2>
<p>${showMoney(order.amount)} on ${shopOf(order.server)?.name}, sent at ${time.format(order.sentAt)}. ${unclear ? "Swiggy's answer was lost. Look in the Swiggy app, under your orders. Until you answer, no new order is sent." : "If you will not pay it, say so here and the amount returns to today's budget."}${order.withheld && " Its payment link was kept back, because it asked for a different amount than you approved."}</p>
<form method="post" action="/settle"><input type="hidden" name="order" value="${order.id}">${codeField("s" + order.id)}
<div class="row"><button name="placed" value="yes">It was placed</button><button name="placed" value="no">It was not placed</button></div></form>
</section>`;
}

const WORDS: Partial<Record<Event, string>> = {
  held: "Waited for your approval",
  approved: "You approved",
  declined: "You said no",
  refused: "Refused",
  payment_link_withheld: "Payment link kept back",
  order_waiting_for_payment: "Waiting for payment",
  order_placed: "Ordered",
  order_not_placed: "Not ordered",
  order_unclear: "No clear answer",
};
const REASONS: Record<string, string> = {
  over_order_limit: "over the limit for one order",
  over_day_limit: "over today's budget",
  would_empty_cart: "would have emptied the cart",
  tool_not_allowed: "tool not allowed",
  declined: "you had said no",
  charged_more_than_approved: "charged more than approved",
  found_in_order_list: "answer lost, found in the order list",
};
const recentLine = (line: Line) => html`<li><span>${WORDS[line.event]}${line.paise !== undefined && ` ${showMoney(line.paise)}`}${line.reason && REASONS[line.reason] && `: ${REASONS[line.reason]}`}</span><span>${time.format(Date.parse(line.time))}</span></li>`;

const layout = (title: string, body: Html, refresh = false) =>
  "<!doctype html>" +
  html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh && html`<meta http-equiv="refresh" content="3">`}<title>${title}</title><style>${new Html(CSS)}</style></head><body><main>${body}</main></body></html>`.markup;

/** The page where the person decides. It reloads itself only while there is nothing to type. */
export function mainPage(guard: Guard, message = ""): string {
  const { perOrder, perDay, now } = guard.settings;
  const waiting = guard.approvals.waiting();
  const open = guard.openOrders().filter((order) => !waiting.some((a) => a.payment?.order === order.id));
  const signedIn = guard.swiggy.signedIn();
  const cards = [
    ...open.filter((order) => order.state === "order_unclear").map(openOrderCard),
    ...waiting.map((a) => (a.payment ? paymentCard(a, guard.affordable(a)) : orderCard(a, guard.savedAddress(a.proposal.cart.addressId), now()))),
    ...open.filter((order) => order.state !== "order_unclear").map(openOrderCard),
  ];
  const recent = guard.ledger.recent(8, Object.keys(WORDS) as Event[]);
  const title = waiting.length > 0 ? `(${waiting.length}) Approve an order` : "Order guard";
  return layout(
    title,
    html`<header><h1>Order guard</h1><span class="soft">${showMoney(guard.ledger.spentToday())} of ${showMoney(perDay)} used today · ${showMoney(perOrder)} per order</span></header>
${message && html`<p class="note" role="status">${message}</p>`}
${!signedIn && html`<section class="card"><h2>Sign in to Swiggy</h2><p>You sign in on Swiggy's own page with your phone number and one-time code. The agent sees neither of them.</p><form method="post" action="/signin">${codeField("signin")}<button class="go">Continue to Swiggy</button></form></section>`}
${cards}
${signedIn && cards.length === 0 && html`<section class="card"><h2>Nothing to approve</h2><p class="soft">When the agent wants to order, the cart appears here. This page reloads by itself.</p></section>`}
${recent.length > 0 && html`<h3>Latest</h3><ul>${recent.map(recentLine)}</ul>`}`,
    signedIn && cards.length === 0,
  );
}

/** A short message with a way back. Used for the payment link too, which is shown only once. */
export function messagePage(title: string, message: string, link?: { href: string; label: string }): string {
  return layout(title, html`<section class="card"><h2>${title}</h2><p>${message}</p><div class="row">${link && html`<a class="button go" href="${link.href}" rel="noreferrer">${link.label}</a>`}<a class="button" href="/">Back</a></div></section>`);
}
