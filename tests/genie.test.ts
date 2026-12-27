import assert from "node:assert/strict";
import { before, test } from "node:test";
import { boot, nonveg, veg } from "./helpers.ts";

let app: Awaited<ReturnType<typeof boot>>;
before(async () => { app = await boot(); });
test.after(() => app.close());

test("headline request: finds, previews, waits, then orders on yes", async () => {
  const c = await app.chat({ ...veg, allergens: ["peanut"] });
  const a = await c.say("order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian");
  assert.ok(a.preview, a.reply);
  assert.equal(a.order, undefined);
  assert.ok(a.preview.cart.total <= 300 && a.preview.cart.eta_minutes <= 30 && a.preview.cart.items[0].spice_level >= 3);
  assert.equal((await c.say("yes")).order.status, "PLACED");
});
test("multi-turn: make it two, swap for something milder", async () => {
  const c = await app.chat(veg);
  const a = await c.say("chilli paneer please");
  assert.ok(a.preview, a.reply);
  const b = await c.say("make it two");
  assert.equal(b.preview.cart.items[0].quantity, 2);
  const s = await c.say("swap the paneer for something less spicy");
  assert.ok(s.preview, s.reply);
  assert.equal(s.preview.cart.items[0].quantity, 2);
  assert.ok(s.preview.cart.items[0].spice_level < b.preview.cart.items[0].spice_level);
});
test("asks once, remembers the answer", async () => {
  const c = await app.chat(veg);
  const q = await c.say("make it two");
  assert.match(q.reply, /\?/);
  assert.equal(q.metrics.tool_calls, 0);
  const a = await c.say("masala dosa");
  assert.equal(a.preview.cart.items[0].quantity, 2, a.reply);
});
test("a yes that does not directly answer a preview places nothing", async () => {
  const c = await app.chat(veg);
  assert.equal((await c.say("yes")).order, undefined);
  await c.say("masala dosa");
  await c.say("show my cart");
  assert.equal((await c.say("yes")).order, undefined);
  await c.say("masala dosa");
  assert.equal((await c.say("yes but make it three")).order, undefined);
});
test("large orders need two separate yeses", async () => {
  const c = await app.chat({ ...veg, city: "Mumbai" });
  await c.say("order 10 paneer biryanis for the office");
  const first = await c.say("yes");
  assert.equal(first.order, undefined);
  assert.match(first.reply, /Nothing is placed/);
  assert.ok((await c.say("yes")).order.total > 2000);
});
test("blocked dish: explains, offers alternatives, adds nothing until chosen", async () => {
  const c = await app.chat({ ...nonveg, city: "Chennai", allergens: ["shellfish"] });
  const a = await c.say("I want prawn curry");
  assert.equal(a.preview, undefined);
  assert.match(a.reply, /shellfish/);
  const b = await c.say("the second one");
  assert.ok(b.preview, b.reply);
});
test("price cap: blocked when stated now, flagged when knowingly passed later", async () => {
  const c = await app.chat(veg);
  assert.ok((await c.say("masala dosa under 280")).preview.cart.total <= 280);
  assert.match((await c.say("make it three")).reply, /above the ₹280/);
});
test("my usual repeats the last order", async () => {
  const c = await app.chat(veg);
  await c.say("2 masala dosa");
  const placed = (await c.say("yes")).order;
  const again = await c.say("my usual please");
  assert.deepEqual(again.preview.cart.items.map((i: any) => [i.dish_id, i.quantity]), placed.items.map((i: any) => [i.dish_id, i.quantity]));
});
test("group order: friends add from a link, under the host's allergens", async () => {
  const token = await app.token({ ...veg, allergens: ["gluten"] });
  const auth = { Authorization: `Bearer ${token}` };
  assert.equal((await app.post("/api/group", {}, auth)).status, 422);
  await app.post("/api/cart/items", { dish_id: "D0001" }, auth);
  const { code } = await (await app.post("/api/group", {}, auth)).json();
  const add = (dish_id: string) => app.post(`/api/group/${code}/items`, { name: "Ravi", dish_id, quantity: 1 });
  assert.equal((await add("D0003")).status, 422);
  const cart = await (await add("D0001")).json();
  assert.deepEqual(cart.items.map((i: any) => i.added_by), ["", "Ravi"]);
  assert.doesNotMatch(JSON.stringify(cart), /budget|address|avoiding/);
});
test("the test logins in the README work", async () => {
  for (const [email, password] of [["veg@twiggy.example", "twiggy-demo-1"], ["nonveg@twiggy.example", "twiggy-demo-2"]])
    assert.equal((await app.post("/api/auth/login", { email, password })).status, 200, email);
});
test("accounts: signup, duplicate, login, logout", async () => {
  const me = { email: "a@b.co", password: "correct horse", ...veg };
  assert.equal((await app.post("/api/auth/signup", me)).status, 201);
  assert.equal((await app.post("/api/auth/signup", me)).status, 409);
  assert.equal((await app.post("/api/auth/login", { ...me, password: "nope nope" })).status, 401);
  const cookie = (await app.post("/api/auth/login", me)).headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  const session = { cookie: cookie.split(";")[0] };
  assert.equal((await fetch(`${app.url}/api/me`, { headers: session })).status, 200);
  assert.equal((await app.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, session)).status, 401, "cookies do not work on /mcp");
  await app.post("/api/auth/logout", {}, session);
  assert.equal((await fetch(`${app.url}/api/me`, { headers: session })).status, 401);
});
test("regression, eval #15: a dish name never matches through the restaurant's name", async () => {
  const c = await app.chat({ ...nonveg, city: "Delhi" });
  const a = await c.say("chicken biryani for two"); // Delhi has no biryani, but it has a restaurant called Biryani Express 93
  assert.equal(a.preview, undefined);
  assert.match(a.reply, /no chicken biryani in Delhi/);
  assert.equal((await c.say("the first one")).preview.cart.items[0].quantity, 2);
});
test("options expire: a later yes does not add an old suggestion", async () => {
  const c = await app.chat(veg);
  await c.say("chilli paneer");
  await c.say("add idli too"); // not sold there, so the cart stays as it is
  const r = await c.say("yes");
  assert.equal(r.order, undefined);
  assert.equal(r.preview.cart.items.length, 1, "shows the unchanged cart again");
  assert.ok((await c.say("yes")).order);
});
test("swapping with an empty cart asks instead of guessing", async () => {
  const r = await (await app.chat(veg)).say("swap the paneer for something less spicy");
  assert.equal(r.preview, undefined);
  assert.match(r.reply, /cart is empty/);
});
test("small talk and unknown messages order nothing", async () => {
  const c = await app.chat(veg);
  for (const t of ["hi", "what's the weather", "yes"]) assert.equal((await c.say(t)).preview, undefined, t);
});
test("several dishes come from one restaurant; add keeps the cart; remove names what is missing", async () => {
  const c = await app.chat(veg);
  const two = await c.say("2 masala dosa and 1 idli");
  assert.deepEqual(two.preview?.cart.items.map((i: any) => i.quantity).sort(), [1, 2], two.reply);
  const d = await app.chat(veg);
  await d.say("masala dosa from Sweet Corner 85");
  assert.equal((await d.say("add idli too")).preview.cart.items.length, 2);
  assert.match((await d.say("remove the biryani")).reply, /no biryani in your cart/);
  assert.equal((await d.say("remove the dosa")).preview.cart.items.length, 1);
});
