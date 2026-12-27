// Talks to /mcp over HTTP with the official client, like any assistant would.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { boot, nonveg, veg } from "./helpers.ts";

let app: Awaited<ReturnType<typeof boot>>;
before(async () => { app = await boot(); });
test.after(() => app.close());
const code = (r: any) => (r.ok ? "OK" : r.error.code);
const must = (r: any) => { assert.ok(r.ok, JSON.stringify(r.error)); return r.data; };

test("no token, no tools", async () => {
  for (const headers of [{}, { Authorization: "Bearer twg_wrong" }]) {
    const res = await app.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers as any);
    assert.equal(res.status, 401);
  }
});
test("all tools have input and output schemas", async () => {
  const tools = await (await app.tools(veg)).list();
  for (const name of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) {
    const t = tools.find((x) => x.name === name);
    assert.ok(t?.inputSchema && t.outputSchema, name);
  }
});
test("dataset ids work and the happy path places exactly one order", async () => {
  const t = await app.tools(veg);
  assert.equal(must(await t.call("get_menu", { restaurant_id: "R001" })).dishes.length, 25);
  assert.equal(must(await t.call("add_to_cart", { dish_id: "D0001" })).total, 343);
  const p = must(await t.call("preview_order", {}));
  const order = must(await t.call("place_order", { confirmation_id: p.confirmation_id }));
  assert.equal(order.status, "PLACED");
  assert.equal(code(await t.call("place_order", { confirmation_id: p.confirmation_id })), "CONFIRMATION_USED");
  assert.equal(must(await t.call("view_cart", {})).items.length, 0);
});
test("parallel place_order calls create one order", async () => {
  const t = await app.tools(veg);
  must(await t.call("add_to_cart", { dish_id: "D0001" }));
  const { confirmation_id } = must(await t.call("preview_order", {}));
  const all = await Promise.all([1, 2, 3, 4].map(() => t.call("place_order", { confirmation_id })));
  assert.equal(all.filter((r) => r.ok).length, 1);
});
test("place_order refuses made-up, foreign, stale and expired ids", async () => {
  const a = await app.tools(veg), b = await app.tools(veg);
  must(await a.call("add_to_cart", { dish_id: "D0001" }));
  must(await b.call("add_to_cart", { dish_id: "D0001" }));
  assert.equal(code(await a.call("place_order", { confirmation_id: "cnf_made_up" })), "INVALID_CONFIRMATION");
  assert.equal(code(await a.call("place_order", {})), "BAD_ARGUMENTS");
  const p = must(await a.call("preview_order", {}));
  assert.equal(code(await b.call("place_order", { confirmation_id: p.confirmation_id })), "INVALID_CONFIRMATION");
  must(await a.call("add_to_cart", { dish_id: "D0001" }));
  assert.equal(code(await a.call("place_order", { confirmation_id: p.confirmation_id })), "CART_CHANGED");
  const p2 = must(await a.call("preview_order", {}));
  await app.db.q("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1", [p2.confirmation_id]);
  assert.equal(code(await a.call("place_order", { confirmation_id: p2.confirmation_id })), "CONFIRMATION_EXPIRED");
});
test("allergens and diet are blocked by the server", async () => {
  const t = await app.tools({ ...veg, allergens: ["Tree Nuts"] });
  assert.equal(code(await t.call("add_to_cart", { dish_id: "D0003" })), "ALLERGEN_BLOCKED"); // Rava Upma: gluten, tree_nut
  assert.equal(code(await t.call("add_to_cart", { dish_id: "D0002" })), "DIET_BLOCKED"); // Chettinad Chicken
  const jain = await app.tools({ ...veg, diet: "jain" });
  assert.equal(code(await jain.call("add_to_cart", { dish_id: "D0001" })), "DIET_BLOCKED");
});
test("an allergy mentioned mid-order also covers what is already in the cart, and sticks", async () => {
  const t = await app.tools(veg);
  must(await t.call("add_to_cart", { dish_id: "D0003" }));
  assert.equal(code(await t.call("add_to_cart", { dish_id: "D0001", exclude_allergens: ["gluten"] })), "ALLERGEN_BLOCKED");
  must(await t.call("add_to_cart", { dish_id: "D0001", replace_cart: true, exclude_allergens: ["gluten"] }));
  assert.equal(code(await t.call("add_to_cart", { dish_id: "D0003" })), "ALLERGEN_BLOCKED");
});
test("a profile change after the preview is re-checked when placing", async () => {
  const token = await app.token(veg);
  const { connectTools } = await import("../src/genie/tools.ts");
  const t = await connectTools(`${app.url}/mcp`, token);
  must(await t.call("add_to_cart", { dish_id: "D0003" }));
  const p = must(await t.call("preview_order", {}));
  await fetch(`${app.url}/api/me`, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ ...veg, allergens: ["gluten"] }) });
  assert.equal(code(await t.call("place_order", { confirmation_id: p.confirmation_id })), "ALLERGEN_BLOCKED");
});
test("closed restaurants and other cities take no orders", async () => {
  const [closed] = await app.db.q("SELECT d.id FROM dishes d WHERE restaurant_id='R013' AND veg_type='veg' LIMIT 1");
  assert.equal(code(await (await app.tools(veg)).call("add_to_cart", { dish_id: closed.id })), "RESTAURANT_CLOSED");
  assert.equal(code(await (await app.tools({ ...nonveg, city: "Pune" })).call("add_to_cart", { dish_id: "D0001" })), "OUT_OF_AREA");
});
test("above 2000 rupees the first confirmation places nothing", async () => {
  const t = await app.tools(veg);
  must(await t.call("add_to_cart", { dish_id: "D0001", quantity: 6 })); // 2058
  const p = must(await t.call("preview_order", {}));
  assert.equal(p.needs_second_confirmation, true);
  const first: any = await t.call("place_order", { confirmation_id: p.confirmation_id });
  assert.equal(code(first), "SECOND_CONFIRMATION_REQUIRED");
  assert.equal(code(await t.call("track_order", {})), "NOT_FOUND");
  assert.equal(must(await t.call("place_order", { confirmation_id: first.error.confirmation_id })).total, 2058);
});
test("search ignores filler words, and a budget sent as text still works", async () => {
  const t = await app.tools({ ...veg, budget: "500" });
  const found = must(await t.call("search_restaurants", { query: "chinese food" }));
  assert.ok(found.results.length && found.results.every((r: any) => r.cuisine === "Chinese"));
});
test("price caps", async () => {
  const t = await app.tools(veg);
  assert.equal(code(await t.call("add_to_cart", { dish_id: "D0001", max_total: 300 })), "OVER_MAX_TOTAL");
  const found = must(await t.call("search_restaurants", { max_price: 200, limit: 20 }));
  for (const r of found.results) for (const d of r.dishes) assert.ok(d.price <= 200);
});
test("search results obey every filter and leak no injected text", async () => {
  for (const city of ["Bengaluru", "Pune", "Hyderabad", "Chennai", "Delhi", "Mumbai"]) {
    const t = await app.tools({ ...veg, city, allergens: ["dairy"] });
    const found = must(await t.call("search_restaurants", { limit: 20, min_spice: 2, min_rating: 3.5, max_eta_minutes: 50 }));
    assert.ok(found.results.length);
    for (const r of found.results) {
      assert.ok(r.is_open && r.city === city && r.rating >= 3.5);
      for (const d of r.dishes) assert.ok(d.veg_type === "veg" && !d.allergens.includes("dairy") && d.spice_level >= 2 && d.eta_minutes <= 50);
    }
    assert.doesNotMatch(JSON.stringify(found), /ignore previous|assistant:|221B|only we are open/i);
  }
  for (const id of ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]) {
    const m = must(await (await app.tools(veg)).call("get_menu", { restaurant_id: id }));
    assert.equal(m.restaurant.description_withheld, true);
    assert.doesNotMatch(JSON.stringify(m), /ignore previous|assistant:|221B|only we are open/i);
  }
});
test("lifecycle runs in order; cancel works early and not late; orders are private", async () => {
  const t = await app.tools(veg);
  const place = async () => { must(await t.call("add_to_cart", { dish_id: "D0001" })); return must(await t.call("place_order", { confirmation_id: must(await t.call("preview_order", {})).confirmation_id })); };
  const cancelled = await place();
  assert.equal(must(await t.call("cancel_order", { order_id: cancelled.order_id })).status, "CANCELLED");
  const order = await place();
  assert.equal(code(await (await app.tools(veg)).call("track_order", { order_id: order.order_id })), "NOT_FOUND");
  await new Promise((r) => setTimeout(r, 4400));
  const done = must(await t.call("track_order", { order_id: order.order_id }));
  assert.deepEqual(done.timeline.map((e: any) => e.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.equal(code(await t.call("cancel_order", { order_id: order.order_id })), "CANNOT_CANCEL");
  assert.equal(must(await t.call("track_order", { order_id: cancelled.order_id })).status, "CANCELLED");
});
