// The rules planner: a complete ordering agent without an LLM. It keeps Genie working when the LLM key is
// missing, rate limited or down, and gives the evals a deterministic baseline.
import type { CartView } from "../commerce.ts";
import { restaurants } from "../catalog.ts";
import type { Offer, Turn } from "./agent.ts";
import { isYes } from "./understand.ts";

const rupees = (o: Offer) => `**${o.name}** (₹${o.price}, ${o.restaurant})`;
const toOffers = (data: any): Offer[] => {
  // One dish per name so three options are three real choices.
  const seen = new Set<string>();
  return data.results.flatMap((r: any) => r.dishes.map((d: any) => ({ dish_id: d.id, name: d.name, price: d.price, restaurant: r.name })))
    .filter((o: Offer) => { const base = o.name.replace(/ \(.*/, ""); return !seen.has(base) && !!seen.add(base); });
};

export function describeOffers(offers: Offer[]) {
  return offers.map((o, i) => `${i + 1}. ${rupees(o)}`).join("\n");
}

export async function runPlanner(turn: Turn): Promise<void> {
  const { signals: s, state, cart, call, say } = turn;
  const quantity = s.quantity ?? 1;

  // ---- Orders already placed ----
  if (s.cancel) {
    const r = await call("cancel_order");
    if (!r.ok && r.error.code === "NOT_FOUND" && cart.items.length) return say('Nothing is placed yet, so there is nothing to cancel. Say "clear my cart" to start over.');
    return say(r.ok ? `Order ${r.data.order_id} is cancelled.` : r.error.message);
  }
  if (s.track) {
    const r = await call("track_order");
    return say(r.ok ? `Order ${r.data.order_id} from ${r.data.restaurant.name} is **${r.data.status.replaceAll("_", " ").toLowerCase()}**.` : r.error.message);
  }
  if (s.showCart) return say(cart.items.length ? `You have ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}. Total ₹${cart.total}.` : "Your cart is empty.");
  if (s.clear) {
    for (const i of cart.items) await call("add_to_cart", { dish_id: i.dish_id, quantity: 0, mode: "set" });
    state.cap = undefined;
    return say("Your cart is empty now. What would you like?");
  }
  if (s.usual) return usual(turn);

  // ---- Editing the cart ----
  const target = findInCart(cart, s.dish);
  if (cart.items.length && (s.setQuantity || s.remove || s.swap)) {
    if (!target) {
      if (s.dish && s.remove) return say(`There is no ${s.dish} in your cart. You have ${cart.items.map((i) => i.name).join(" and ")}.`);
      if (!s.swap || !s.dish) return say(`Which one: ${cart.items.map((i) => i.name).join(" or ")}?`);
    } else if (s.setQuantity) {
      const r = await call("add_to_cart", { dish_id: target.dish_id, quantity, mode: "set" });
      return say(r.ok ? `Done, ${quantity} × ${target.name}.` : r.error.message);
    } else if (s.remove) {
      const r = await call("add_to_cart", { dish_id: target.dish_id, quantity: 0, mode: "set" });
      return say(r.ok ? `Removed ${target.name}.${r.data.items.length ? "" : " Your cart is empty now."}` : r.error.message);
    } else return swap(turn, target);
  }

  // ---- Nothing we can act on: say so instead of guessing a dish ----
  const understood = s.dish || s.cuisine || s.restaurantId || s.unknownRestaurant || s.anything || s.diet || s.allergens.length
    || s.minSpice !== undefined || s.maxSpice !== undefined || s.maxPrice || s.maxEta;
  if (!understood && !turn.wasAsked)
    return say(cart.items.length
      ? `I didn't catch that. Your cart has ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}. Say "place the order" to order it, or tell me what to change.`
      : "Hi! Tell me what you feel like eating, for example \"something spicy under ₹300\" or \"masala dosa for two\".");

  // ---- Several dishes, or one more for the current cart ----
  if (s.dishes) return addSeveral(turn, s.dishes);
  if (s.addOn && s.dish && cart.restaurant) {
    const here = await call("search_restaurants", { query: s.dish, restaurant_id: cart.restaurant.id });
    const offer = here.ok && here.data.query_matched === "dish" ? toOffers(here.data)[0] : undefined;
    if (offer) return add(turn, offer, quantity, true);
    return say(`${cart.restaurant.name} has no ${s.dish} that fits, and one order is one restaurant. Your cart is unchanged.`);
  }

  // ---- A new request ----
  if (s.unknownRestaurant) say(`I can't find a restaurant called "${s.unknownRestaurant}" in ${turn.user.city}. `);
  if (s.restaurantId && restaurants.get(s.restaurantId)!.city !== turn.user.city) {
    const r = restaurants.get(s.restaurantId)!;
    return say(`${r.name} is in ${r.city}, and you are in ${turn.user.city}, so it can't deliver to you.`);
  }
  const filters = {
    query: s.dish, cuisine: s.cuisine, restaurant_id: s.restaurantId, min_spice: s.minSpice, max_spice: s.maxSpice,
    ...(state.cap ? { max_price: Math.floor(state.cap / quantity) } : {}),
  };
  let found = await call("search_restaurants", filters);
  if (!found.ok) return say(found.error.message);

  // Asked for a dish by name and only the default budget is in the way: look above it, and let the preview flag the price.
  if (!found.data.results.length && s.dish && !state.cap && found.data.left_out.over_price)
    found = await call("search_restaurants", { ...filters, max_price: 5000 });
  if (!found.ok) return say(found.error.message);

  const offers = s.dish && found.data.query_matched === "restaurant" ? [] : toOffers(found.data); // a dish was named, so a restaurant's name is not a match
  if (offers.length && !s.unknownRestaurant) {
    const added = await add(turn, offers[0], quantity);
    const others = offers.slice(1, 3);
    state.offers = others; // what is left to choose from; the first is already in the cart
    if (others.length && !s.dish) say(` Other options: ${others.map(rupees).join(" or ")}.`);
    return added;
  }

  // ---- Nothing fits: say why, then offer the nearest thing. Never quietly add something else. ----
  const { left_out, left_out_examples } = found.data;
  if (!s.unknownRestaurant) {
    const asked = s.dish ?? (s.cuisine === "Desserts" ? "desserts" : s.cuisine ? `${s.cuisine} food` : "that");
    if (left_out.allergen || left_out.diet) say(`I can't order ${asked} for you. ${left_out_examples[0]} `);
    else if (left_out.too_slow) say(`Nothing matching ${asked} can arrive in ${s.maxEta} minutes. `);
    else if (left_out.over_price) say(`Nothing matching ${asked} fits ₹${state.cap ?? turn.user.budget}. `);
    else if (left_out.closed) say("The restaurants that serve it are closed. ");
    else say(`I found no ${asked} in ${turn.user.city} right now. `);
  }
  if (!(await findClose(turn)).length) return say("Nothing else fits your limits either. Would you like to change the price or time?");
  say(`The closest I have:\n${describeOffers(state.offers)}\nWant one of these? Say the number.`);
}

/**
 * Real dishes near a request that could not be met, stored as the options on offer. Loosens one thing at a time
 * and keeps price and safety limits. Used by both engines, so alternatives always come from the catalogue.
 */
export async function findClose({ signals: s, state, call }: Turn, tried: { query?: string; cuisine?: string } = {}): Promise<Offer[]> {
  const dish = s.dish ?? tried.query, cuisine = s.cuisine ?? tried.cuisine;
  const price = state.cap ? { max_price: Math.floor(state.cap / (s.quantity ?? 1)) } : {};
  const attempts = [
    ...(cuisine ? [{ cuisine, ...price }] : []),
    ...(dish?.includes(" ") ? dish.split(" ").map((query) => ({ query, ...price })) : []),
    ...(s.minSpice !== undefined || s.maxSpice !== undefined ? [{ min_spice: s.minSpice, max_spice: s.maxSpice, ...price }] : []),
    price,
  ];
  for (const attempt of attempts) {
    const near = await call("search_restaurants", attempt);
    if (!near.ok || !near.data.results.length) continue;
    return (state.offers = toOffers(near.data).slice(0, 3));
  }
  return (state.offers = []);
}

/**
 * "The first one", "2", or a yes to a single option. Handled in code for both engines: the LLM evals showed the
 * model offering Idli Sambar first and then adding Lemon Rice. Returns false when the message is not a pick.
 */
export async function pickOffer(turn: Turn): Promise<boolean> {
  const { signals: s, state, cart, say } = turn;
  const short = s.text.trim().split(/\s+/).length <= 6 && !s.dish && !s.cuisine && !s.swap && !s.setQuantity;
  const picks = s.pick || s.anything || (state.offers.length === 1 && isYes(s.text));
  if (!state.offers.length || !short || !picks) return false;
  const offer = state.offers[(s.pick ?? 1) - 1];
  if (!offer) {
    state.offers = [...state.offers]; // keep them for one more message
    say(`There ${state.offers.length === 1 ? "is only 1 option" : `are only ${state.offers.length} options`}. Which one would you like?`);
    return true;
  }
  // Same restaurant: add to what is there. Another one: it has to replace the cart, and the preview shows that.
  await add(turn, offer, s.quantity ?? 1, cart.restaurant?.name === offer.restaurant);
  return true;
}

const findInCart = (cart: CartView, dish?: string) =>
  dish ? cart.items.find((i) => dish.split(" ").every((w) => i.name.toLowerCase().includes(w))) : cart.items.length === 1 ? cart.items[0] : undefined;

async function add({ call, say, state }: Turn, offer: Offer, quantity: number, keepCart = false) {
  const r = await call("add_to_cart", { dish_id: offer.dish_id, quantity, mode: "set", replace_cart: !keepCart });
  state.offers = [];
  say(r.ok ? `I picked ${quantity} × ${rupees(offer)}.` : r.error.message);
}

/** "2 dosas and an idli": one order is one restaurant, so find one that has them all. */
async function addSeveral(turn: Turn, wanted: { dish: string; quantity: number }[]) {
  const { call, say } = turn;
  const menus: Map<string, any>[] = [];
  for (const w of wanted) {
    const r = await call("search_restaurants", { query: w.dish, limit: 20 });
    if (!r.ok) return say(r.error.message);
    if (!r.data.results.length || r.data.query_matched !== "dish")
      return say(`I can't add ${w.dish}: ${r.data.left_out_examples[0] ?? `I found none that fits in ${turn.user.city}.`} Shall I look for the rest without it?`);
    menus.push(new Map(r.data.results.map((x: any) => [x.id, x])));
  }
  const shared = [...menus[0].keys()].find((id) => menus.every((m) => m.has(id)));
  if (!shared) return say(`No single restaurant near you has ${wanted.map((w) => w.dish).join(" and ")}, and one order is one restaurant. Which one matters most?`);
  for (const [i, w] of wanted.entries()) {
    const dish = menus[i].get(shared).dishes[0];
    const r = await call("add_to_cart", { dish_id: dish.id, quantity: w.quantity, mode: "set", replace_cart: i === 0 });
    if (!r.ok) return say(`I stopped at ${dish.name}: ${r.error.message}`);
  }
  say(`Both from ${menus[0].get(shared).name}, so they arrive together.`.replace("Both", wanted.length > 2 ? "All" : "Both"));
}

/** "Swap the paneer for something less spicy": same restaurant first, so the rest of the order survives. */
async function swap({ call, say, signals: s, cart, state }: Turn, old: CartView["items"][number]) {
  const want = {
    max_spice: s.lessSpicy ? old.spice_level - 1 : s.maxSpice, min_spice: s.minSpice, cuisine: s.cuisine,
    ...(s.cheaper ? { max_price: old.unit_price - 1 } : state.cap ? { max_price: state.cap } : {}),
  };
  if (s.lessSpicy && old.spice_level === 0) return say(`${old.name} is already not spicy at all.`);
  const others = cart.items.length > 1;
  const here = { restaurant_id: cart.restaurant!.id };
  const kind = old.name.split(" (")[0];
  // Cheaper usually means the same dish for less, so try that first.
  const places = [...(s.cheaper && !others ? [{ query: kind }] : []), here, ...(others ? [] : [{}])];
  for (const where of places) {
    const found = await call("search_restaurants", { ...want, ...where });
    if (!found.ok) return say(found.error.message);
    const next = toOffers(found.data).find((o) => o.dish_id !== old.dish_id && (s.cheaper || o.name.split(" (")[0] !== kind));
    if (!next) continue;
    if (others) await call("add_to_cart", { dish_id: old.dish_id, quantity: 0, mode: "set" });
    const r = await call("add_to_cart", { dish_id: next.dish_id, quantity: old.quantity, mode: "set", replace_cart: !others });
    return say(r.ok ? `Swapped ${old.name} for ${rupees(next)}.` : r.error.message);
  }
  say(`I found nothing ${s.lessSpicy ? "milder" : s.cheaper ? "cheaper" : "else"} that fits. Your cart is unchanged.`);
}

/** "My usual": the most recent order, or the most recent one from the restaurant named. */
async function usual({ call, say, signals: s }: Turn) {
  const past = await call("get_past_orders");
  if (!past.ok) return say(past.error.message);
  const last = past.data.orders.find((o: any) => (s.restaurantId ? o.restaurant.id === s.restaurantId : true)
    && (!s.unknownRestaurant || o.restaurant.name.toLowerCase().includes(s.unknownRestaurant.toLowerCase())));
  if (!last) return say("I don't have a past order to repeat yet. What would you like to eat?");
  let first = true;
  const problems: string[] = [];
  for (const i of last.items) {
    const r = await call("add_to_cart", { dish_id: i.dish_id, quantity: i.quantity, mode: "set", replace_cart: first });
    if (r.ok) first = false; else problems.push(r.error.message);
  }
  say(first ? `I can't repeat that order: ${problems.join(" ")}` : `Your usual from ${last.restaurant.name}. ${problems.join(" ")}`);
}
