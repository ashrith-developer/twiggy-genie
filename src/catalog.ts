// Read-only catalogue. Loaded from Postgres once at boot: 3,000 rows filter in about a millisecond in memory.
import type { Db } from "./db.ts";
import { config } from "./config.ts";
import { AppError, allergensOf, dishProblem, safeDescription, type Diet, type Limits } from "./rules.ts";

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}
/** The parts of a user the catalogue needs. */
export interface Eater { city: string; lat: number; lng: number; diet: Diet; allergens: string[]; budget: number }

export const restaurants = new Map<string, Restaurant>();
export const dishes = new Map<string, Dish>();
const menus = new Map<string, Dish[]>();

export async function loadCatalog(db: Db) {
  for (const r of await db.q<Restaurant>("SELECT * FROM restaurants ORDER BY id")) restaurants.set(r.id, r);
  for (const d of await db.q<Dish>("SELECT * FROM dishes ORDER BY id")) {
    dishes.set(d.id, d);
    menus.set(d.restaurant_id, [...(menus.get(d.restaurant_id) ?? []), d]);
  }
}

// Used when a user gives no exact location: the middle of each city's restaurants.
export const CITIES: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.968, lng: 77.5871 }, Mumbai: { lat: 19.059, lng: 72.8782 },
  Delhi: { lat: 28.6225, lng: 77.2146 }, Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Pune: { lat: 18.5116, lng: 73.8745 }, Chennai: { lat: 13.0689, lng: 80.2747 },
};
export const CUISINES = ["South Indian", "North Indian", "Chinese", "Street Food", "Healthy", "Seafood", "Biryani", "Desserts"];

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h)); // haversine
}

export function etaMinutes(eater: Eater, r: Restaurant, prepMinutes: number) {
  return Math.ceil(prepMinutes + ((distanceKm(eater, r) * config.roadFactor) / config.riderKmph) * 60);
}

export function isOpen(r: Restaurant, now = new Date()) {
  if (!r.is_open) return false;
  if (!config.enforceOpenHours) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [from, to] = r.open_hours.split("-").map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to; // 18:00-02:00 crosses midnight
}

export interface SearchFilters {
  query?: string; cuisine?: string; restaurant_id?: string; veg_only?: boolean; diet?: Diet; exclude_allergens?: string[];
  min_spice?: number; max_spice?: number; max_price?: number; min_rating?: number; max_eta_minutes?: number;
  sort?: "best" | "price" | "eta" | "rating"; limit?: number; dishes_per_restaurant?: number;
}

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** Every query word must start some word of the text ("biryanis" matches "Biryani"). Numbers must match exactly. */
export function matchesQuery(query: string, text: string) {
  const have = words(text);
  return words(query).every((w) => {
    if (/^\d+$/.test(w)) return have.includes(w);
    const stem = w.length > 3 ? w.replace(/s$/, "") : w;
    return have.some((h) => h.startsWith(stem));
  });
}

export const dishView = (d: Dish, r: Restaurant, eater: Eater) => ({
  id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
  allergens: allergensOf(d), price: d.price, prep_minutes: d.prep_minutes, rating: d.rating,
  eta_minutes: etaMinutes(eater, r, d.prep_minutes),
});

export const restaurantView = (r: Restaurant, eater: Eater) => ({
  id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, ...safeDescription(r), rating: r.rating,
  is_open: isOpen(r), open_hours: r.open_hours, price_band: r.price_band,
  distance_km: Math.round(distanceKm(eater, r) * 10) / 10,
});

const FILLER = /\b(food|foods|dish|dishes|meals?|cuisine|restaurants?|lunch|dinner)\b/gi; // "chinese food" means Chinese
export function search(eater: Eater, limits: Limits, f: SearchFilters) {
  f = { ...f, query: f.query?.replace(FILLER, " ").trim() || undefined };
  // A query means a dish. Only when no dish in the city has that name do we read it as a restaurant or cuisine.
  // The two are never mixed: "chicken biryani" must not match Chicken Kathi Roll at Biryani Express.
  const inCity = [...restaurants.values()].filter((r) => r.city === eater.city && (!f.restaurant_id || r.id === f.restaurant_id));
  const isDishName = !f.query || inCity.some((r) => menus.get(r.id)?.some((d) => matchesQuery(f.query!, d.name)));
  const cuisine = f.cuisine && CUISINES.find((c) => c.toLowerCase() === f.cuisine!.toLowerCase());
  if (f.cuisine && !cuisine) throw new AppError("UNKNOWN_CUISINE", `Unknown cuisine "${f.cuisine}".`, { known: CUISINES });
  // With no stated price, the profile budget applies. Callers can go higher only by saying so.
  const maxPrice = f.max_price ?? eater.budget;
  // Dishes that matched what was asked for but were left out, by reason, so the agent can explain itself.
  const left_out = { allergen: 0, diet: 0, over_price: 0, too_slow: 0, closed: 0 };
  const left_out_examples: string[] = [];
  const found: { r: Restaurant; dishes: ReturnType<typeof dishView>[]; score: number }[] = [];

  for (const r of inCity) {
    if (f.query && !isDishName && !matchesQuery(f.query, `${r.name} ${r.cuisine}`)) continue;
    if (cuisine && r.cuisine !== cuisine) continue;
    if (f.min_rating && r.rating < f.min_rating) continue;
    const ok: ReturnType<typeof dishView>[] = [];
    for (const d of menus.get(r.id) ?? []) {
      if (f.query && isDishName && !matchesQuery(f.query, d.name)) continue;
      if (f.min_spice !== undefined && d.spice_level < f.min_spice) continue;
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
      if (f.veg_only && d.veg_type !== "veg") continue;
      const problem = dishProblem(d, limits);
      if (problem) {
        left_out[problem.code === "ALLERGEN_BLOCKED" ? "allergen" : "diet"]++;
        if (left_out_examples.length < 3) left_out_examples.push(problem.message);
        continue;
      }
      if (!isOpen(r)) { left_out.closed++; continue; }
      if (d.price > maxPrice) { left_out.over_price++; continue; }
      const view = dishView(d, r, eater);
      if (f.max_eta_minutes && view.eta_minutes > f.max_eta_minutes) { left_out.too_slow++; continue; }
      ok.push(view);
    }
    if (!ok.length) continue;
    const value = (d: (typeof ok)[number]) =>
      f.sort === "price" ? -d.price : f.sort === "eta" ? -d.eta_minutes : f.sort === "rating" ? d.rating
        : d.rating + r.rating / 2 - d.eta_minutes / 40;
    ok.sort((a, b) => value(b) - value(a));
    found.push({ r, dishes: ok.slice(0, f.dishes_per_restaurant ?? 4), score: f.sort === "rating" ? r.rating : value(ok[0]) });
  }
  found.sort((a, b) => b.score - a.score);
  return {
    results: found.slice(0, f.limit ?? 5).map(({ r, dishes }) => ({ ...restaurantView(r, eater), dishes })),
    total_restaurants: found.length,
    query_matched: (!f.query ? "none" : isDishName ? "dish" : found.length ? "restaurant" : "none") as "none" | "dish" | "restaurant",
    applied: { city: eater.city, diets: limits.diets, avoiding: limits.allergens, max_price: maxPrice },
    left_out, left_out_examples,
  };
}

export function getRestaurant(id: string): Restaurant {
  const r = restaurants.get(id);
  if (!r) throw new AppError("NOT_FOUND", `No restaurant with id ${id}.`);
  return r;
}
export function getDish(id: string): Dish {
  const d = dishes.get(id);
  if (!d) throw new AppError("NOT_FOUND", `No dish with id ${id}.`);
  return d;
}

export function menu(eater: Eater, limits: Limits, restaurantId: string) {
  const r = getRestaurant(restaurantId);
  return {
    restaurant: restaurantView(r, eater),
    dishes: (menus.get(r.id) ?? []).map((d) => {
      const problem = dishProblem(d, limits);
      return { ...dishView(d, r, eater), safe_for_you: !problem, blocked_reason: problem?.message ?? null };
    }),
  };
}
