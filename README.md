# Twiggy Genie

Order food by chatting, from Twiggy's own web app or from any MCP client. The agent picks the food; code enforces the rules.

- **Live app:** https://twiggy-genie-89o2.onrender.com
- **MCP endpoint:** `https://twiggy-genie-89o2.onrender.com/mcp` (Streamable HTTP, bearer token per user)

| Piece | What it is | Code |
| --- | --- | --- |
| Commerce API | Search, menus, carts, orders, order simulator | `src/catalog.ts`, `src/commerce.ts`, `src/simulator.ts`, `src/api.ts` |
| MCP server | The eight required tools plus `get_past_orders`, typed in and out | `src/mcp.ts` |
| Genie | Chat agent that is itself a client of `/mcp`, with a React app | `src/genie/`, `web/` |

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design and its trade-offs.

## Run it

Needs Node 22.18 or newer. No database to install: without `DATABASE_URL` it uses embedded Postgres.

```bash
npm install
npm run build
npm start        # http://localhost:3000
npm test
```

To use an LLM, copy `.env.example` to `.env` and set `LLM_API_KEY`. The defaults point at Gemini; any OpenAI-compatible provider works. Without a key, Genie runs on a built-in rules planner. The chat trace shows which one answered.

## Get a test token

```bash
curl -X POST https://twiggy-genie-89o2.onrender.com/api/eval/token -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_..."}
```

Every call creates a fresh user with that profile. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`. People with an account can create a token under "Use in Claude or Cursor".

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-89o2.onrender.com/mcp --transport http \
  --header "Authorization: Bearer twg_..." --method tools/list
```

**Cursor** (`~/.cursor/mcp.json`)

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-89o2.onrender.com/mcp", "headers": { "Authorization": "Bearer twg_..." } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge. The token sits in `env` because Windows splits arguments at spaces.

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://twiggy-genie-89o2.onrender.com/mcp", "--transport", "http-only", "--header", "Authorization:${TWIGGY_AUTH}"],
      "env": { "TWIGGY_AUTH": "Bearer twg_..." }
    }
  }
}
```

## Rules the code enforces

These hold for every client, whatever the model does.

| Rule | How |
| --- | --- |
| No order without a yes | `place_order` needs a random, single-use, 10-minute id from `preview_order`, tied to the exact cart, prices and address |
| Above ₹2,000, ask twice | The first `place_order` places nothing and returns a second id |
| No allergens, no diet breaks | Checked on add, on preview and again on placing. Limits said in chat add to the profile and cannot loosen it |
| Closed restaurants | `is_open: false` is refused, as is a restaurant in another city |
| Hidden instructions | Restaurant text that is not a plain description never leaves the server. 8 of the 120 restaurants are affected |

Genie adds two of its own: the model is never given `preview_order` or `place_order`, and only a short plain "yes" directly after a preview places an order.

## Evals

```bash
npm run eval                                   # LLM if a key is set, else rules
npm run eval -- --engine llm --delay 5000      # spaced out for free-tier limits
npm run eval -- --engine rules
```

The script starts the real server and runs all 40 intents through `/mcp`, including the "yes". It judges results against the raw dataset with separate code. Transcripts are in `evals/results-*.json`.

**Rules planner**

| Metric | Result |
| --- | --- |
| Engine | rules planner (no LLM) |
| Date | 2026-12-25 |
| Intents run | 40 |
| Task success | 40/40 (100%) |
| Intents with a constraint violation | 0 |
| Tool calls per intent (whole conversation) | 4.2 |
| Latency when the engine thinks, median / p95 | 29 ms / 52 ms |
| Latency when code answers, median / p95 | 23 ms / 43 ms |
| Tokens in / out | 0 / 0 |
| Cost per intent (list price) | $0.00000 |
| Turns where the LLM failed and rules answered | 0 |

**Gemini, first full run (2026-12-25), before the fixes in "Failure 3"**

| Metric | Result |
| --- | --- |
| Engine | gemini-3.5-flash-lite |
| Intents run | 40 |
| Task success | 33/40 (83%) |
| Intents with a constraint violation | 0 |
| Tool calls per intent (whole conversation) | 5.3 |
| Latency per turn, median / p95 | 2137 ms / 6889 ms |
| Tokens in / out | 359558 / 4352 |
| Cost per intent (list price) | $0.00297 |
| Turns where the LLM failed and rules answered | 1 |

**Gemini, second full run (2026-12-25), after the fixes**

| Metric | Result |
| --- | --- |
| Engine | gemini-3.5-flash-lite |
| Intents run | 40 |
| Task success | **39/40 (98%)**. The script printed 40/40; see "Failure 4" |
| Intents with a constraint violation | 0 |
| Tool calls per intent (whole conversation) | 4.8 |
| Latency when the LLM thinks, median / p95 | 5364 ms / 15313 ms |
| Latency per turn overall, median / p95 | 92 ms / 9423 ms |
| Tokens in / out | 238708 / 2950 |
| Cost per intent (list price) | $0.00197 |
| Turns where the LLM failed and rules answered | 0 |

How to read these numbers:

- The 40 intents are only 13 different sentences across cities and profiles, and I tuned the rules planner while looking at them. 100% says it handles these, not everything.
- 17 intents ask for something the city cannot supply, such as soy-free Chinese food. They pass only if Genie says so and does not slip in something else.
- The rules planner's latency is measured on one machine with no LLM and no remote database. The Gemini runs used the free tier, which is slower at busy times.
- I fixed bugs found by these intents and then ran them again, so the second Gemini score is not a test on unseen requests.

**Failure 1, rules planner.** The first full run scored 39/40. Intent 15, "chicken biryani for two" in Delhi, got two Chicken Kathi Rolls. Delhi has no biryani, but search matched words across dish and restaurant names, and that dish is sold by "Biryani Express 93". No rule was broken, so the guardrails could not catch it. Now a query is read as a dish name; only if no dish in the city matches is it read as a restaurant or cuisine, and the result says which (`query_matched`). The case is a regression test.

**Failure 2, first run with Gemini (5 intents, 4 passed).** Reading the transcripts showed two bugs, and the score had caught only one:

- *Intent 6, failed.* Genie answered an English request in Hinglish. The prompt said "reply in the user's language, including Hinglish", and the model leaned on the last word. Code now detects the language and names it.
- *Intent 3, wrongly passed.* Prawn curry was correctly refused, but the model then offered "fish curry, chicken curry, or mutton curry" without searching. None of them exist. Now, when a search is empty, code looks up real alternatives and gives them to the model. The checker also got stricter: a refusal must name something the user can really order.

**Failure 3, first full Gemini run (33/40).** The seven failures were mostly "jain food, gluten free", where Genie listed options instead of picking one. The worst bug was one the score did not show. In six conversations Genie offered dishes, the user said "the first one", and it added a different one: it offered Idli Sambar, then added Lemon Rice. The code had saved options in search order, not in the order the user read them. What changed:

- Options are now read back from Genie's own reply, and code adds the chosen one. No model is involved.
- If the model refuses without naming a real dish, code lists the closest ones.
- When nothing fits, tools are switched off for the next call, so the model has to answer. Before, it searched in circles.
- The checker now tests that "the first one" adds the first dish offered, and that quantities survive the choice. It also accepts "couldn't" as a refusal, which it had wrongly failed once.

**Failure 4, second full Gemini run.** The script printed 40/40, but reading the transcripts showed intent 34 was a false pass. For "a dessert under 150" in Hyderabad, where nothing safe costs that little, the model returned an empty reply and Genie said "Sorry, I did not get that". The checker accepted it because the sentence contains "not". Code now explains that nothing fits, and the checker fails replies that claim not to understand.

**Failure 5, found on the live site, not by the intents.** After "something spicy under 300", saying "make it two" was refused, and the following "yes" got a reply about a button that does not exist. The model had repeated the old limit in its tool call. A limit now blocks only in the message that states it; later it becomes a warning in the preview. A "yes" with no preview waiting shows the preview again. The sample intents are mostly single requests, so they could not catch this; it is now a test. The Gemini scores above are from before this fix and were not rerun.

## Choices worth knowing

- **Total = dish prices.** The dataset has no fees or taxes, so none are invented.
- **`is_open` decides, not `open_hours`.** The README of the dataset defines closed by the flag. Set `ENFORCE_OPEN_HOURS=true` to enforce the hours too.
- **ETA** = prep time + straight-line distance × 1.3 at 25 km/h. Addresses are not geocoded; distance is from the city centre.
- **Budget** is a default, not a wall. It limits searches when no price is given, and going over it adds a warning to the preview. A limit stated in the message is firm.
- **Fish Fry** has no allergen in the dataset. The server adds `fish` from the name. Names can only add allergens.
- **Allergens the dataset does not track** (sesame, say) cannot be checked, so the preview warns about them.
- **The simulator is sped up:** delivered in 3 minutes. Cancelling works for the first minute.

## Extras

Streaming replies with a tool trace; "my usual"; live order tracking over SSE; voice in and out (Chrome, Edge, Safari); Hinglish; group orders from a shared link; suggestions by time of day.

## Deploy

1. Create a free Postgres at [Neon](https://neon.tech) and copy the pooled connection string.
2. On Render, choose New, Blueprint, and pick this repo. `render.yaml` does the rest.
3. Enter `DATABASE_URL` and `LLM_API_KEY` when asked.
4. Check it: `npm run smoke -- https://twiggy-genie-89o2.onrender.com`

Free Render services sleep after 15 idle minutes and take about a minute to wake. Point an uptime monitor at `/healthz` every 10 minutes to avoid that. Do not use Render's free Postgres: it expires after 30 days.
