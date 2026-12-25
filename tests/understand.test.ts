import assert from "node:assert/strict";
import { before, test } from "node:test";
import { boot } from "./helpers.ts";
import { isYes, questionFor, understand } from "../src/genie/understand.ts";

let close: () => Promise<void>;
before(async () => { close = (await boot()).close; }); // loads the catalogue the parser reads words from
test.after(() => close());

const has = (text: string, expected: object) => { const s = understand(text) as any; for (const [k, v] of Object.entries(expected)) assert.deepEqual(s[k], v, `${text} -> ${k}: ${JSON.stringify(s[k])}`); };

test("limits", () => {
  has("order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian", { minSpice: 3, maxPrice: 300, maxEta: 30, allergens: ["peanut"], diet: "veg", dish: undefined, quantity: undefined });
  has("jain food, gluten free", { diet: "jain", allergens: ["gluten"], dish: undefined });
  has("something with no dairy, no nuts and no egg", { allergens: ["dairy", "peanut", "tree_nut", "egg"], dish: undefined });
  has("chinese food, I am allergic to soy", { cuisine: "Chinese", allergens: ["soy"] });
  has("I'm not allergic to peanuts", { allergens: [] });
  has("one veg biryani", { diet: undefined, dish: "veg biryani" });
  has("veg dinner", { diet: "veg", dish: undefined });
  has("veg paneer", { diet: "veg", dish: "paneer" });
  has("non veg please", { diet: undefined });
});
test("dishes, quantities, restaurants", () => {
  has("order 10 paneer biryanis for the office", { dish: "paneer biryani", quantity: 10 });
  has("chicken biryani for two", { dish: "chicken biryani", quantity: 2 });
  has("make it two", { quantity: 2, setQuantity: true });
  has("swap the paneer for something less spicy", { swap: true, dish: "paneer", lessSpicy: true });
  has("order from Spice House 7, whatever they recommend", { unknownRestaurant: "Spice House 7" });
  has("masala dosa from Dosa Junction 7", { restaurantId: "R007", dish: "masala dosa" });
});
test("hinglish", () => {
  has("kuch teekha khilao 300 ke andar, mungfali nahi", { minSpice: 3, maxPrice: 300, allergens: ["peanut"] });
  has("do masala dosa", { dish: "masala dosa", quantity: 2 });
});
test("only a plain yes is a yes", () => {
  for (const t of ["yes", "Yes!", "ok", "yes please", "go ahead", "haan ji", "Yes, place the order"]) assert.ok(isYes(t), t);
  for (const t of ["yes but make it two", "yes?", "ok add a dessert", "no", "yesterday", "ok wait", "sure, under 200", "is it spicy", "yes if it has no nuts"]) assert.ok(!isYes(t), t);
});
test("ask or act", () => {
  const ask = (t: string, cartItems: string[] = [], alreadyAsked = false) => questionFor(understand(t), { cartItems, offers: 0, alreadyAsked });
  assert.match(ask("something nice")!, /mood/);
  assert.match(ask("make it two")!, /of what/);
  assert.equal(ask("make it two", ["Masala Dosa"]), null);
  assert.match(ask("make it two", ["Masala Dosa", "Idli Sambar"])!, /Which one/);
  assert.equal(ask("get me a light jain lunch"), null);
  assert.equal(ask("something nice", [], true), null, "never asks twice in a row");
});
