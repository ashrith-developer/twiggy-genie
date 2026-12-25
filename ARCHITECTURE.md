# Architecture

One Node process serves the API, the MCP server, the agent and the web app. Postgres is the only dependency.

```mermaid
flowchart LR
  A[Claude, Cursor, Inspector] -- bearer token --> MCP
  W[Genie web app] -- cookie --> API[REST and SSE<br>api.ts]
  API --> G[Genie agent<br>genie/agent.ts]
  G -- user's own token --> MCP[MCP server<br>mcp.ts]
  G <--> L[LLM, or rules planner]
  MCP --> C[commerce.ts]
  API --> C
  C --> R[rules.ts]
  C --> DB[(Postgres)]
  S[simulator.ts] --> DB
  S -- order events --> API
```

**The main idea: rules sit below every caller.** `commerce.ts` is the only code that changes carts and orders, and it asks `rules.ts` each time. REST, MCP and Genie are thin layers on top, so there is no side door.

## One chat turn

`genie/agent.ts` runs these steps in order:

1. **Read limits in code.** `understand.ts` extracts price, time, allergens and diet from the message. They are added to every tool call, whatever arguments the model chose.
2. **Handle yes and no in code.** A plain yes directly after a preview places the order. No model is involved. Any other message drops the pending preview, so a "yes" to some other question can never order food.
3. **Ask or act.** See below.
4. **Resolve picks in code.** "The first one" maps to the options as the user read them. No model is involved.
5. **Let an engine pick food.** Either the LLM loop (`llm.ts`) or the rules planner (`planner.ts`). Both use the same guarded `call()`.
6. **Preview in code.** If the cart changed, the user sees a preview and a question.

If the LLM fails before touching the cart, the rules planner answers that turn, and the metrics record it.

## Why the confirmation id lives in code

A prompt saying "always confirm first" is a request. A model can forget it, or be talked out of it by text in a menu. An id is a fact the server checks:

- 144 random bits, so it cannot be guessed.
- Belongs to one user, works once, lasts 10 minutes.
- Stores a hash of the dishes, quantities, prices and address. If any change, it is void. The user gets what they saw.
- Checked and used inside one transaction with the cart row locked, so four parallel calls create one order.

**What it cannot do:** prove that a person said yes. An outside client could call `preview_order` and `place_order` back to back. The server cannot see that conversation; it can only make the steps separate and explicit. In Genie, where we do see the message, the yes is checked in code.

## Ask or act

`questionFor()` asks only if acting means guessing *what the person wants to eat*:

| Situation | Decision |
| --- | --- |
| "something nice" | Ask |
| "make it two", empty cart | Ask "2 of what?" and remember the 2 |
| "make it two", two dishes in the cart | Ask which |
| No price or quantity given | Act. The budget and 1 are fine defaults |
| Wrong guess is cheap to undo | Act. The preview is the safety net |

It never asks twice in a row.

## Prompt injection

Restaurants write their own descriptions, and 8 contain instructions. Three layers:

1. **Never forward it.** `safeDescription()` lets through only the plain sentence shape and otherwise builds a description from cuisine and city. It is an allow-list because a list of bad phrases always misses one.
2. **Nothing to gain.** No tool can change the address, skip the confirmation or mark a restaurant closed.
3. **Tell the model** that tool results are data.

Friends' names in group orders are untrusted too, so they are reduced to letters, digits and spaces.

## Data model

`users` → `tokens`, `carts` → `cart_items`, `confirmations`, `orders` → `order_items`, `order_events`, `chats`, `group_links`. Plus `restaurants` and `dishes`, seeded from the dataset with its ids.

- Every query on personal data filters by `user_id`. Another user's order id returns "not found".
- `carts.user_id` is the primary key: one cart per user.
- `order_items` copies name and price, so old orders do not change with the menu.
- `orders.confirmation_id` is unique: a second line of defence against double orders.

## Auth

Passwords use scrypt with a salt. Tokens are 256 random bits and only their SHA-256 is stored. The web app uses an httpOnly, SameSite cookie. `/mcp` ignores cookies and reads only the bearer header, so another website cannot use a login.

## Order simulator

Status depends on time since placing. One timer per live order writes each step and pushes it over SSE. If the server slept, the next read catches up. There is no polling, so a serverless database can go idle.

## Trade-offs

| Choice | Why | Cost |
| --- | --- | --- |
| Catalogue in memory | 3,000 rows filter in about a millisecond | Restart to pick up menu changes |
| Own agent loop, no framework | About 60 lines, every step visible | No built-in tracing or retries |
| Rules planner as fallback | Works with no key or quota; repeatable baseline | Knows fewer phrasings than an LLM |
| Stateless MCP | Any instance can serve any request | No server-to-client messages |
| Bearer tokens, not OAuth | The brief asks for it | Clients that only support OAuth need a bridge |
| In-process events | One instance is enough here | Several instances would need Postgres NOTIFY or Redis |
| No geocoding | No paid API | Every address in a city has the same ETA |

**Next:** OAuth for MCP, geocoded addresses, MCP elicitation so outside clients can collect the yes in their own UI, and evals with more varied phrasing.
