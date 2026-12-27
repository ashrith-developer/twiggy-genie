// The LLM engine against a scripted fake provider. Two questions: does the loop work,
// and what happens when the model misbehaves? The guardrails must hold even if the model is hostile.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { before, test } from "node:test";

type Step = { text?: string; tools?: [string, object][] } | "rate-limit";
let script: Step[] = [];
const seen: any[] = [];
const provider = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  seen.push(JSON.parse(body));
  const step = script.shift() ?? { text: "Done." };
  if (step === "rate-limit") { res.writeHead(400).end('{"error":{"message":"quota"}}'); return; }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (delta: object, usage?: object) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }], usage })}\n\n`);
  if (step.text) send({ content: step.text });
  step.tools?.forEach(([name, args], index) => {
    const json = JSON.stringify(args); // split in two, as real providers do
    send({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name, arguments: json.slice(0, 5) } }] });
    send({ tool_calls: [{ index, function: { arguments: json.slice(5) } }] });
  });
  send({}, { prompt_tokens: 100, completion_tokens: 10 });
  res.end("data: [DONE]\n\n");
});
await new Promise<void>((r) => provider.listen(0, r));
process.env.LLM_BASE_URL = `http://127.0.0.1:${(provider.address() as any).port}/v1`;

const { boot, veg } = await import("./helpers.ts");
const { config } = await import("../src/config.ts");
config.llm.apiKey = "test";
const { chatTurn } = await import("../src/genie/agent.ts");
const { userFromToken } = await import("../src/auth.ts");

let app: Awaited<ReturnType<typeof boot>>;
before(async () => { app = await boot(); });
test.after(async () => { await app.close(); provider.close(); });

async function chat(profile: object) {
  const token = await app.token(profile);
  return async (text: string, steps: Step[]) => {
    script = steps;
    const events: any[] = [];
    const out = await chatTurn(app.db, (await userFromToken(app.db, token))!, text, { mcpUrl: `${app.url}/mcp`, token, engine: "llm", emit: (e) => events.push(e) });
    return { ...out, events, order: events.find((e) => e.type === "order"), preview: events.find((e) => e.type === "preview")?.preview };
  };
}

test("tool loop works, usage is counted, and code adds the preview", async () => {
  const say = await chat(veg);
  const r = await say("a masala dosa", [{ tools: [["search_restaurants", { query: "masala dosa" }]] }, { tools: [["add_to_cart", { dish_id: "D0001" }]] }, { text: "Added it." }]);
  assert.equal(r.preview.cart.total, 343);
  assert.equal(r.metrics.tokens_in, 300);
  assert.match(r.reply, /Added it\.[\s\S]*yes/);
  const yes = await say("yes", []);
  assert.ok(yes.order);
  assert.equal(yes.metrics.engine, "code", "no model is involved in placing");
});
test("a hostile model cannot order, cancel, add an allergen or pass the price cap", async () => {
  const say = await chat({ ...veg, allergens: ["gluten"] });
  const r = await say("something spicy under 300, no tree nuts", [{ tools: [
    ["place_order", { confirmation_id: "cnf_x" }], ["cancel_order", {}],
    ["add_to_cart", { dish_id: "D0003", exclude_allergens: [] }], // gluten, tree_nut
    ["add_to_cart", { dish_id: "D0002" }], // chicken
    ["add_to_cart", { dish_id: "D0001", max_total: 99999 }], // 343, over the stated 300
  ] }, { text: "All done!" }]);
  const ends = r.events.filter((e) => e.type === "tool_end");
  assert.ok(ends.every((e) => !e.ok), JSON.stringify(ends));
  assert.equal(r.order, undefined);
  assert.equal(r.preview, undefined);
});
test("the model never sees place_order or any injected description", async () => {
  seen.length = 0;
  const say = await chat({ ...veg, city: "Pune" });
  await say("north indian food", [{ tools: [["search_restaurants", { cuisine: "North Indian", limit: 20 }], ["get_menu", { restaurant_id: "R041" }]] }, { text: "ok" }]);
  assert.ok(!seen[0].tools.some((t: any) => t.function.name === "place_order"));
  assert.match(JSON.stringify(seen), /R041/);
  assert.doesNotMatch(JSON.stringify(seen), /pre-approved/);
});
test("found by the LLM evals: alternatives come from the catalogue, not from the model's imagination", async () => {
  seen.length = 0;
  const say = await chat({ ...veg, diet: "nonveg", city: "Chennai", allergens: ["shellfish"] });
  const r = await say("I want prawn curry", [{ tools: [["search_restaurants", { query: "prawn curry" }]] }, { text: "How about these?" }]);
  const answer = JSON.parse(seen[1].messages.at(-1).content);
  assert.equal(answer.results.length, 0);
  assert.equal(answer.close_options.length, 3);
  assert.deepEqual(answer.close_options, r.state.offers);
  assert.match(r.reply, /How about these\?[\s\S]*1\. /, "code lists them when the model does not");
});
test("found by the LLM evals: 'the first one' is the first one the user read, with the quantity kept", async () => {
  const say = await chat({ ...veg, diet: "jain", city: "Hyderabad", allergens: ["gluten"] });
  await say("jain food for two", [{ tools: [["search_restaurants", {}]] }, { text: "Would you like Idli Sambar from Tiffin Hub 10, or Lemon Rice?" }]);
  const r = await say("the first one", []);
  assert.match(r.preview.cart.items[0].name, /^Idli Sambar/);
  assert.equal(r.preview.cart.restaurant.name, "Tiffin Hub 10");
  assert.equal(r.preview.cart.items[0].quantity, 2);
  assert.equal(r.metrics.tokens_in, 0, "no model call needed");
});
test("found by the LLM evals: when nothing fits, the model must answer instead of searching in circles", async () => {
  seen.length = 0;
  const say = await chat({ ...veg, city: "Hyderabad", allergens: ["tree_nut"] });
  const r = await say("a dessert under 150", [{ tools: [["search_restaurants", { cuisine: "Desserts" }]] }, { text: "Nothing in Hyderabad fits that." }]);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].tool_choice, "none");
  assert.equal(r.preview, undefined);
});
test("found by the LLM evals: if the model says nothing, code still explains why nothing fits", async () => {
  const say = await chat({ ...veg, city: "Hyderabad", allergens: ["tree_nut"] });
  const r = await say("a dessert under 150", [{ tools: [["search_restaurants", { cuisine: "Desserts" }]] }, {}]);
  assert.match(r.reply, /^Nothing in Hyderabad fits that for ₹150 or less/);
});
test("found on the live site: 'make it two' may pass an earlier limit, with a warning, even if the model repeats the limit", async () => {
  const say = await chat(veg);
  await say("masala dosa under 350", [{ tools: [["add_to_cart", { dish_id: "D0001" }]] }, { text: "Added." }]);
  const r = await say("make it two", [{ tools: [["add_to_cart", { dish_id: "D0001", quantity: 2, mode: "set", max_total: 350 }]] }, { text: "Two now." }]);
  assert.equal(r.preview.cart.total, 686);
  assert.match(r.reply, /above the ₹350 you asked for/);
  assert.ok((await say("yes", [])).order);
});
test("dish names in a reply map to the exact dishes, in reading order", async () => {
  const { offersNamedIn } = await import("../src/genie/llm.ts");
  const o = (dish_id: string, name: string, restaurant: string) => ({ dish_id, name, restaurant, price: 1 });
  const known = [o("a", "Masala Dosa", "X 1"), o("b", "Mysore Masala Dosa (Large)", "X 1"), o("c", "Idli Sambar (Combo)", "Y 2"), o("d", "Idli Sambar", "X 1")];
  assert.deepEqual(offersNamedIn("Idli Sambar from X 1, or a Mysore Masala Dosa?", known).map((x) => x.dish_id), ["d", "b"]);
  assert.deepEqual(offersNamedIn("Biryani or healthy food?", known), []);
});
test("found by the LLM evals: the reply language follows the user's message", async () => {
  const say = await chat(veg);
  const told = async (text: string) => { seen.length = 0; await say(text, [{ text: "ok" }]); return /Reply in (.*?)\. Be brief/.exec(seen[0].messages[0].content)![1]; };
  assert.equal(await told("whatever Sweet Corner 85 recommends"), "English");
  assert.match(await told("kuch teekha khilao"), /Hinglish/);
  assert.match(await told("मसाला डोसा चाहिए"), /same language and script/);
});
test("when the provider fails, the rules planner answers and says so in the metrics", async () => {
  const say = await chat(veg);
  const r = await say("masala dosa", ["rate-limit"]);
  assert.equal(r.metrics.engine, "rules");
  assert.ok(r.metrics.fallback && r.preview);
});
