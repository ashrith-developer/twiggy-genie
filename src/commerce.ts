// Carts, previews and orders. Every rule is enforced here, below both the REST API and the MCP server,
// so no client (Genie, Claude Desktop, a script) can go around it.
import { createHash, randomBytes } from "node:crypto";
import type { Db, Query } from "./db.ts";
import type { User } from "./auth.ts";
import { config } from "./config.ts";
import { dishes, etaMinutes, getDish, getRestaurant, isOpen, menu, search, type SearchFilters } from "./catalog.ts";
import { AppError, dishProblem, normaliseAllergens, TRACKED_ALLERGENS, type Diet, type Limits } from "./rules.ts";
import { dueEvents, orderBus, scheduleOrder, type OrderStatus } from "./simulator.ts";

interface CartRow { restaurant_id: string | null; extra_allergens: string[]; extra_diets: Diet[] }
interface ItemRow { dish_id: string; added_by: string; quantity: number }
export interface OrderLimits { exclude_allergens?: string[]; diet?: Diet }

// ---------- Limits: profile + whatever was said for this order ----------
const limitsFor = (user: User, cart: CartRow, extra: OrderLimits = {}): Limits => ({
  diets: [...new Set([user.diet, ...cart.extra_diets, ...(extra.diet ? [extra.diet] : [])])],
  allergens: [...new Set([...user.allergens, ...cart.extra_allergens, ...normaliseAllergens(extra.exclude_allergens ?? [])])],
});

/** Loads the cart and locks its row, so two requests for one user cannot interleave inside a transaction. */
async function lockCart(q: Query, userId: string) {
  await q("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const [cart] = await q<CartRow>("SELECT * FROM carts WHERE user_id=$1 FOR UPDATE", [userId]);
  return { cart, items: await loadItems(q, userId) };
}
const loadItems = (q: Query, userId: string) =>
  q<ItemRow>("SELECT dish_id, added_by, quantity FROM cart_items WHERE user_id=$1 ORDER BY dish_id, added_by", [userId]);
async function readCart(q: Query, userId: string) {
  const [cart] = await q<CartRow>("SELECT * FROM carts WHERE user_id=$1", [userId]);
  return { cart: cart ?? { restaurant_id: null, extra_allergens: [], extra_diets: [] }, items: await loadItems(q, userId) };
}

function cartView(user: User, cart: CartRow, items: ItemRow[]) {
  const lines = items.map((i) => {
    const d = getDish(i.dish_id);
    return { dish_id: d.id, name: d.name, spice_level: d.spice_level, quantity: i.quantity, unit_price: d.price, line_total: d.price * i.quantity, added_by: i.added_by };
  });
  const r = cart.restaurant_id && items.length ? getRestaurant(cart.restaurant_id) : null;
  const total = lines.reduce((sum, l) => sum + l.line_total, 0);
  const limits = limitsFor(user, cart);
  return {
    restaurant: r && { id: r.id, name: r.name, cuisine: r.cuisine },
    items: lines, total, // no delivery fee or tax: the dataset has none, so dish prices are the total
    eta_minutes: r && etaMinutes(user, r, Math.max(...items.map((i) => getDish(i.dish_id).prep_minutes))), // dishes cook in parallel
    budget: user.budget, over_budget: total > user.budget,
    diets: limits.diets, avoiding: limits.allergens,
  };
}
export type CartView = ReturnType<typeof cartView>;

/** Throws unless this dish may be in this user's order right now. */
function assertOrderable(user: User, limits: Limits, dishId: string) {
  const dish = getDish(dishId);
  const r = getRestaurant(dish.restaurant_id);
  const problem = dishProblem(dish, limits);
  if (problem) throw new AppError(problem.code, problem.message);
  if (!isOpen(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders.`);
  if (r.city !== user.city) throw new AppError("OUT_OF_AREA", `${r.name} is in ${r.city}; the delivery address is in ${user.city}.`);
  return { dish, r };
}

// ---------- Catalogue reads that respect the user's limits ----------
export async function searchFor(db: Db, user: User, f: SearchFilters) {
  const { cart } = await readCart(db.q, user.id);
  return search(user, limitsFor(user, cart, f), f);
}
export async function menuFor(db: Db, user: User, restaurantId: string) {
  const { cart } = await readCart(db.q, user.id);
  return menu(user, limitsFor(user, cart), restaurantId);
}

// ---------- Cart ----------
export async function viewCart(db: Db, user: User) {
  const { cart, items } = await readCart(db.q, user.id);
  return cartView(user, cart, items);
}

export interface CartChange extends OrderLimits {
  dish_id: string; quantity?: number;
  mode?: "add" | "set"; // "set" makes the quantity exact; set 0 removes the dish
  replace_cart?: boolean; max_total?: number; added_by?: string;
}
export function changeCart(db: Db, user: User, change: CartChange) {
  const { dish_id, quantity = 1, mode = "add", added_by = "" } = change;
  return db.tx(async (q) => {
    const { cart, items } = await lockCart(q, user.id);
    const existing = items.find((i) => i.dish_id === dish_id && i.added_by === added_by);
    const newQuantity = mode === "set" ? quantity : (existing?.quantity ?? 0) + quantity;

    if (newQuantity <= 0) { // removing is always allowed
      await q("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2 AND added_by=$3", [user.id, dish_id, added_by]);
    } else {
      if (newQuantity > config.maxQuantity) throw new AppError("TOO_MANY", `At most ${config.maxQuantity} of one dish per order.`);
      const limits = limitsFor(user, cart, change);
      const { dish, r } = assertOrderable(user, limits, dish_id);
      const otherRestaurant = items.length > 0 && cart.restaurant_id !== r.id;
      if (otherRestaurant && !change.replace_cart)
        throw new AppError("DIFFERENT_RESTAURANT", `The cart holds dishes from ${getRestaurant(cart.restaurant_id!).name}. One order is one restaurant. Pass replace_cart=true to start over.`);
      const kept = change.replace_cart ? [] : items.filter((i) => i !== existing);
      for (const i of kept) assertOrderable(user, limits, i.dish_id); // a new allergy may rule out what is already there
      const total = kept.reduce((s, i) => s + getDish(i.dish_id).price * i.quantity, 0) + dish.price * newQuantity;
      if (change.max_total !== undefined && total > change.max_total)
        throw new AppError("OVER_MAX_TOTAL", `That makes the total ₹${total}, above the ₹${change.max_total} limit. Nothing was added.`, { total });

      if (change.replace_cart) await q("DELETE FROM cart_items WHERE user_id=$1", [user.id]);
      await q("UPDATE carts SET restaurant_id=$2, extra_allergens=$3, extra_diets=$4 WHERE user_id=$1",
        [user.id, r.id, limits.allergens.filter((a) => !user.allergens.includes(a)), limits.diets.filter((d) => d !== user.diet)]);
      await q(`INSERT INTO cart_items VALUES ($1,$2,$3,$4) ON CONFLICT (user_id,dish_id,added_by) DO UPDATE SET quantity=$4`,
        [user.id, dish_id, added_by, newQuantity]);
    }
    const after = await readCart(q, user.id);
    return cartView(user, after.cart, after.items);
  });
}

export const clearCart = (db: Db, user: User) => db.q("DELETE FROM carts WHERE user_id=$1", [user.id]);

// ---------- Preview and confirmation ----------
// The confirmation id is a random, single-use ticket for one exact cart. If anything the user was shown
// changes (dish, quantity, price, address), the hash no longer matches and the ticket is worthless.
const cartHash = (user: User, items: ItemRow[]) =>
  createHash("sha256").update(JSON.stringify([user.address, items.map((i) => [i.dish_id, i.added_by, i.quantity, getDish(i.dish_id).price])])).digest("hex");

async function issueConfirmation(q: Query, user: User, items: ItemRow[], stage: 1 | 2) {
  const id = `cnf_${randomBytes(18).toString("base64url")}`;
  const expires = new Date(Date.now() + config.confirmationTtlMs);
  await q("INSERT INTO confirmations (id,user_id,cart_hash,stage,expires_at) VALUES ($1,$2,$3,$4,$5)", [id, user.id, cartHash(user, items), stage, expires]);
  return { id, expires_at: expires.toISOString() };
}

export function previewOrder(db: Db, user: User, opts: { max_total?: number } = {}) {
  return db.tx(async (q) => {
    const { cart, items } = await lockCart(q, user.id);
    if (!items.length) throw new AppError("EMPTY_CART", "The cart is empty. Add a dish first.");
    const limits = limitsFor(user, cart);
    for (const i of items) assertOrderable(user, limits, i.dish_id);
    const view = cartView(user, cart, items);
    if (opts.max_total !== undefined && view.total > opts.max_total)
      throw new AppError("OVER_MAX_TOTAL", `The total is ₹${view.total}, above the ₹${opts.max_total} limit.`, { total: view.total });

    const warnings: string[] = [];
    if (view.over_budget) warnings.push(`₹${view.total} is above your usual budget of ₹${user.budget}.`);
    const highValue = view.total > config.highValueLimit;
    if (highValue) warnings.push(`Orders above ₹${config.highValueLimit} need a second confirmation.`);
    const untracked = limits.allergens.filter((a) => !(TRACKED_ALLERGENS as readonly string[]).includes(a));
    if (untracked.length) warnings.push(`Restaurants do not report ${untracked.join(", ")}. Check with ${view.restaurant!.name} before eating.`);

    const c = await issueConfirmation(q, user, items, 1);
    return { confirmation_id: c.id, expires_at: c.expires_at, cart: view, deliver_to: user.address, needs_second_confirmation: highValue, warnings };
  });
}

export type PlaceResult =
  | { placed: true; order: OrderView }
  | { placed: false; confirmation_id: string; expires_at: string; total: number };

export async function placeOrder(db: Db, user: User, confirmationId: string): Promise<PlaceResult> {
  const outcome = await db.tx(async (q) => {
    const { cart, items } = await lockCart(q, user.id);
    const [c] = await q("SELECT * FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE", [confirmationId, user.id]);
    if (!c) throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation id. Call preview_order and show it to the user.");
    if (c.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation id was already used. Each one works once.");
    if (new Date(c.expires_at) <= new Date()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation expired. Preview the order again.");
    if (!items.length || c.cart_hash !== cartHash(user, items)) throw new AppError("CART_CHANGED", "The cart changed after the preview. Preview it again.");
    // Re-check the rules: the profile may have changed since the preview.
    const limits = limitsFor(user, cart);
    for (const i of items) assertOrderable(user, limits, i.dish_id);
    const view = cartView(user, cart, items);
    await q("UPDATE confirmations SET used_at=now() WHERE id=$1", [c.id]);

    // Large order: the first yes only buys a second ticket.
    if (view.total > config.highValueLimit && c.stage === 1) {
      const next = await issueConfirmation(q, user, items, 2);
      return { placed: false as const, confirmation_id: next.id, expires_at: next.expires_at, total: view.total };
    }

    const orderId = `ORD-${randomBytes(4).toString("hex").toUpperCase()}`;
    const placedAt = new Date();
    await q(`INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,status,total,address,eta_minutes,placed_at) VALUES ($1,$2,$3,$4,'PLACED',$5,$6,$7,$8)`,
      [orderId, user.id, cart.restaurant_id, c.id, view.total, user.address, view.eta_minutes, placedAt]);
    for (const l of view.items)
      await q("INSERT INTO order_items VALUES ($1,$2,$3,$4,$5,$6)", [orderId, l.dish_id, l.added_by, l.name, l.unit_price, l.quantity]);
    await q("INSERT INTO order_events VALUES ($1,'PLACED',$2)", [orderId, placedAt]);
    await q("DELETE FROM carts WHERE user_id=$1", [user.id]);
    return { placed: true as const, orderId, placedAt };
  });
  if (!outcome.placed) return outcome;
  scheduleOrder(db, { id: outcome.orderId, user_id: user.id, placed_at: outcome.placedAt });
  return { placed: true, order: await getOrder(db, user, outcome.orderId) };
}

// ---------- Orders ----------
const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"]; // once cooking starts it is too late

export async function getOrder(db: Db, user: User, orderId?: string) {
  const [found] = await db.q(
    `SELECT * FROM orders WHERE user_id=$1 AND ($2::text IS NULL OR id=$2) ORDER BY placed_at DESC LIMIT 1`, [user.id, orderId ?? null]);
  if (!found) throw new AppError("NOT_FOUND", orderId ? `No order ${orderId} on this account.` : "You have no orders yet.");
  await dueEvents(db, found.id); // catch up if the server slept
  const [o] = await db.q("SELECT * FROM orders WHERE id=$1", [found.id]);
  const items = await db.q<{ dish_id: string; name: string; price: number; quantity: number; added_by: string }>(
    "SELECT dish_id,name,price,quantity,added_by FROM order_items WHERE order_id=$1 ORDER BY dish_id", [o.id]);
  const events = await db.q<{ status: string; at: Date }>("SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY at", [o.id]);
  const r = getRestaurant(o.restaurant_id);
  return {
    order_id: o.id as string, status: o.status as OrderStatus, restaurant: { id: r.id, name: r.name }, items,
    total: o.total as number, address: o.address as string, eta_minutes: o.eta_minutes as number,
    placed_at: new Date(o.placed_at).toISOString(), can_cancel: CANCELLABLE.includes(o.status),
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}
export type OrderView = Awaited<ReturnType<typeof getOrder>>;

export async function cancelOrder(db: Db, user: User, orderId?: string) {
  const order = await getOrder(db, user, orderId);
  // The status test is inside the UPDATE, so a simulator step in between cannot be overwritten.
  const done = await db.q("UPDATE orders SET status='CANCELLED' WHERE id=$1 AND status = ANY($2) RETURNING id", [order.order_id, CANCELLABLE]);
  if (!done.length) throw new AppError("CANNOT_CANCEL", `Order ${order.order_id} is ${order.status.replaceAll("_", " ").toLowerCase()} and can no longer be cancelled.`);
  await db.q("INSERT INTO order_events VALUES ($1,'CANCELLED',now()) ON CONFLICT DO NOTHING", [order.order_id]);
  orderBus.emit(user.id, { order_id: order.order_id, status: "CANCELLED" });
  return getOrder(db, user, order.order_id);
}

/** Preference memory: recent orders plus the dishes this user orders most. */
export async function pastOrders(db: Db, user: User) {
  const ids = await db.q<{ id: string }>("SELECT id FROM orders WHERE user_id=$1 AND status<>'CANCELLED' ORDER BY placed_at DESC LIMIT 5", [user.id]);
  const orders = [];
  for (const { id } of ids) {
    const o = await getOrder(db, user, id);
    orders.push({ order_id: o.order_id, status: o.status, restaurant: o.restaurant, total: o.total, placed_at: o.placed_at,
      items: o.items.map(({ dish_id, name, quantity }) => ({ dish_id, name, quantity })) });
  }
  const usuals = await db.q<{ dish_id: string; times: number; quantity: number }>(
    `SELECT i.dish_id, count(DISTINCT o.id)::int AS times, max(i.quantity)::int AS quantity
     FROM orders o JOIN order_items i ON i.order_id=o.id
     WHERE o.user_id=$1 AND o.status<>'CANCELLED' AND i.added_by='' GROUP BY i.dish_id ORDER BY times DESC, max(o.placed_at) DESC LIMIT 5`, [user.id]);
  return {
    orders,
    usuals: usuals.filter((u) => dishes.has(u.dish_id)).map((u) => {
      const d = getDish(u.dish_id);
      return { ...u, name: d.name, price: d.price, restaurant: { id: d.restaurant_id, name: getRestaurant(d.restaurant_id).name } };
    }),
  };
}
