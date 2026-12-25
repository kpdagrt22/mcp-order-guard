# How it works

```text
 agent ──► guard (localhost:8765) ──► Swiggy's MCP server
             ▲        │
   person ───┘        └──► ledger.jsonl
   (page + code)
```

The agent only knows the guard's address. The guard holds the sign-in token, so there is no other way to Swiggy for the agent.

## What happens to a call

| Kind | Tools | Treatment |
|---|---|---|
| Read | search, menus, carts, order lists, tracking | Passed on. Only text and data come back, without phone numbers. |
| Cart | `update_food_cart`, `update_cart`, coupons, emptying | Passed on one at a time. A change that would drop another restaurant's cart is refused. |
| Order | `place_food_order`, `checkout` | Held, see below. |
| Payment | `check_payment_status`, `confirm_order` | Passed on, but only for orders that this guard sent, and not while a higher UPI amount waits for the person. |
| Anything else | such as `delete_address`, or a tool added later | Hidden and refused. |

The guard never passes on the bytes it received. It reads a message, checks it and writes it out again. A message that can be read in two ways, such as one with two names, therefore reaches Swiggy only in the way that the guard checked.

## An order, step by step

1. **Is an earlier order unclear?** Then stop. The person must answer first.
2. **Read the live cart from Swiggy.** What the agent says about the cart does not count.
3. **Check the limits.** Over a limit means no. The page has no button to go over it, because a limit that can be clicked away under pressure is not a limit.
4. **Ask the person.** The page shows the items, charges, total, address, payment and note. The call stays open for 45 seconds. After that the agent is told to come back.
5. **Read the cart again.** The approval belongs to a hash of everything the person saw. Any difference starts a new question. What the guard sends is built from the checked values, not copied from the agent's message.
6. **Write the order to the ledger, then send it.** If it cannot be written down, it is not sent.
7. **Read the answer.** Placed, waiting for payment, clearly refused, or unclear.

Steps 1 to 7 run for one call at a time, together with all cart changes. If the agent hangs up before step 6, nothing is sent. If it hangs up later, the guard still waits for the answer.

If the answer to a cart change is lost, the change may still arrive at Swiggy. All approvals end, and no order goes out for one minute.

## When the answer is unclear

A timeout, a broken connection, HTTP 5xx, an unknown error text or an answer without an order number can all mean that the order exists. Swiggy's documentation says [not to repeat such a call](https://mcp.swiggy.com/builders/docs/build/ship-to-production/) and that a missing entry in the order list proves nothing. So:

- The guard notes the order numbers before it sends, waits three seconds and compares.
- It does this even after a clear no, such as "This item is out of stock".
- A new number means the order was placed. The total in the list counts. A UPI order then waits for its payment.
- No new number and no clear no means **unclear**. The amount still counts as spent, and no order goes out until the person has looked in the Swiggy app and answered on the page.

Only two things count as a clear no: HTTP 401, 403 or 429, which stop a call at the door, and a sentence that names a thing and why it cannot be ordered. Single words are not enough, because "unavailable" or "closed" can also describe a broken connection. Error codes inside an HTTP 200 answer are not enough either.

An open payment gives its amount back to the budget only if Swiggy reports `isTerminalFailure`, or if the person says so. A failed confirmation does not, because the money may already be gone.

An order that was on its way when the guard stopped is treated the same way after a restart.

## Why a code, and not only a button

An agent can often open web pages or send requests on the same computer. A button alone would let it approve its own order. The guard code is shown only in the guard's terminal, and every approval needs it, like a UPI PIN. There are no cookies or sessions to steal.

The code has eight characters, which makes about 850 billion possibilities. So the guard needs no pause after wrong tries, and an agent cannot lock the person out by guessing. Wrong tries are reported in the terminal.

Saying no to an order, or to a question whose time is up, needs no code, because it can never cost money. Saying no to a payment does need it: that answer gives the amount back to the budget.

## When the UPI link asks for more

The guard searches the whole answer for payment links and compares the highest amount with the approved total. If it is higher or cannot be read, the agent gets neither the link nor the payment number. The person sees the difference on the page and decides. Until then the agent can neither confirm nor check this payment, also after a restart.

The same check runs over every answer to the agent, also order lists, payment status and error texts. A link passes only if it came with an order whose amount was approved, or asks for exactly that amount. The real payment number is replaced by a stand-in wherever it appears.

One gap remains. Swiggy's bridge links do not show an amount. The guard recognises them by their field name and by the payment number in them. A new one that appears only in the middle of a sentence, with no payment number, would pass. Your UPI app shows the amount before you enter your PIN.

## Why the ledger is one file

The log and the budget cannot disagree if they are the same thing. On every start the guard reads the file, checks the chain of hashes and adds up the day. A last line that was cut off by a crash is dropped. That is safe: the guard acts only after a line is completely on disk.

## What was tested, and how

- `npm test` runs the guard over real HTTP against the practice server, including lost answers, timeouts, price changes and parallel calls.
- `test/attacks.test.ts` holds the ways around the guard, and the false alarms, that two reviews found. Each one happened once.
- The practice server follows the tool names, fields and payment steps in Swiggy's public documentation. It is an imitation. The live server may differ in ways that only a real sign-in will show.
