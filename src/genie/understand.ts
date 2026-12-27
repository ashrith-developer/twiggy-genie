// Turns a message into structured signals with plain code. Used three ways:
//  1. hard limits (price, allergens, diet, time) are read here and forced onto every tool call, whatever the LLM does
//  2. the yes / no gate before an order
//  3. the whole understanding step of the rules planner, which runs when no LLM is available
import { dishes, matchesQuery, restaurants } from "../catalog.ts";
import { normaliseAllergens, type Diet } from "../rules.ts";

export interface Signals {
  text: string;
  maxPrice?: number; maxEta?: number; minSpice?: number; maxSpice?: number; lessSpicy?: boolean; cheaper?: boolean;
  diet?: Diet; allergens: string[];
  cuisine?: string; dish?: string; restaurantId?: string; unknownRestaurant?: string;
  quantity?: number; setQuantity?: boolean;
  swap?: boolean; remove?: boolean; pick?: number;
  track?: boolean; cancel?: boolean; usual?: boolean; showCart?: boolean; clear?: boolean;
  anything?: boolean;
  addOn?: boolean;                             // "add idli too": keep the cart
  dishes?: { dish: string; quantity: number }[]; // "2 dosas and an idli": set only when two or more are named
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, twenty: 20, dozen: 12, couple: 2,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, das: 10,
};
const NUM = `(\\d{1,2}|${Object.keys(NUMBER_WORDS).join("|")})`;
const toNumber = (s: string) => NUMBER_WORDS[s] ?? Number(s);

const CUISINE_WORDS: [RegExp, string][] = [
  [/\bsouth indian\b/, "South Indian"], [/\bnorth indian\b/, "North Indian"], [/\b(chinese|indo-?chinese)\b/, "Chinese"],
  [/\b(street food|snacks?|chaat)\b/, "Street Food"], [/\b(healthy|salads?|diet food)\b/, "Healthy"], [/\bseafood\b/, "Seafood"],
  [/\b(desserts?|sweets?|sweet dish|meetha|mithai)\b/, "Desserts"],
];
const ALLERGEN = "tree nuts?|nuts?|peanuts?|groundnuts?|mungfali|moongphali|dairy|milk|lactose|cheese|gluten|wheat|maida|soya?|eggs?|anda|shellfish|prawns?|shrimps?|crabs?|fish|seafood|cashews?|kaju|almonds?|pistachios?";
const LIST = `((?:${ALLERGEN})(?:(?:\\s*,\\s*|\\s+(?:and|or|aur|ya)\\s+|\\s*,\\s*(?:and|or)\\s+)(?:no\\s+)?(?:${ALLERGEN}))*)`;
const AVOID = [
  new RegExp(`\\b(?:no|without|avoid|bina|minus|allergic to|allergy to|allergies to|can'?t (?:eat|have)|cannot (?:eat|have)|don'?t (?:eat|have))\\s+(?:any\\s+)?${LIST}`, "g"),
  new RegExp(`\\b${LIST}[\\s-]*(?:free|allergy|nahi|mat|nahin)\\b`, "g"),
];

// Words that name food, taken from the catalogue itself ("Paneer Butter Masala (Combo)" -> paneer, butter, masala).
let foodWords: Set<string> | undefined;
const singular = (w: string) => (w.length > 3 ? w.replace(/s$/, "") : w);
function vocabulary() {
  if (!foodWords) {
    foodWords = new Set();
    for (const d of dishes.values())
      for (const w of d.name.replace(/\(.*?\)/g, "").toLowerCase().match(/[a-z]+/g) ?? []) foodWords.add(singular(w));
    foodWords.delete("veg"); // a diet, not a dish
  }
  return foodWords;
}
const GENERIC = new Set(["salad", "chaat"]); // also cuisine words; the cuisine reading is broader

/** "veg biryani" names a dish (Veg Dum Biryani). "veg dinner" states a diet. */
const isVegDish = (dish: string) => [...dishes.values()].some((d) => d.name.startsWith("Veg ") && matchesQuery(dish, d.name));

/** Longest run of adjacent food words: "swap the chilli paneer please" -> "chilli paneer". */
function findDish(text: string): string | undefined {
  let best: string[] = [], run: string[] = [];
  for (const w of [...(text.match(/[a-z]+|\|/g) ?? []), "|"]) {
    if (vocabulary().has(singular(w)) || (w === "veg" && !run.length)) run.push(singular(w));
    else { if (run.length > best.length && run.join() !== "veg") best = run; run = []; }
  }
  if (best[0] === "veg" && !isVegDish(best.join(" "))) best = best.slice(1);
  return best.length && best.join() !== "veg" ? best.join(" ") : undefined;
}

export function understand(raw: string): Signals {
  let t = ` ${raw.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ")} `;
  const s: Signals = { text: raw, allergens: [] };

  // Allergens first, then cut those phrases out, so "no peanuts" is never read as a wish for peanuts.
  if (!/\bnot allergic\b|\bno allerg/.test(t))
    for (const re of AVOID)
      t = t.replace(re, (_m, list: string) => { s.allergens.push(...normaliseAllergens(list.replace(/\bno\b/g, "").split(/,|\band\b|\bor\b|\baur\b|\bya\b/))); return " | "; });
  if (/\beggless\b/.test(t)) s.allergens.push("egg");
  if (/\bvegan\b/.test(t)) { s.diet = "veg"; s.allergens.push("dairy", "egg"); }
  s.allergens = [...new Set(s.allergens)];

  if (/\bjain\b/.test(t)) s.diet = "jain";
  else if (/\b(eggetarian|egg is (?:ok|fine))\b/.test(t)) s.diet = "eggetarian";
  else if (/\b(vegetarian|vegan|pure veg|shakahari)\b/.test(t.replace(/non[- ]?veg\w*/g, "")) || (/\bveg\b/.test(t) && !/\bnon[- ]?veg/.test(t) && !/^veg /.test(findDish(t) ?? ""))) s.diet = "veg";

  const price = /(?:under|below|within|less than|max(?:imum)?|upto|up to|budget(?: of| is)?|not more than|at most)\s*(?:₹|rs\.?|inr|rupees)?\s*(\d{2,5})(?!\s*(?:min|k?m\b))/.exec(t)
    ?? /(?:₹|rs\.?\s?)\s*(\d{2,5})/.exec(t) ?? /(\d{2,5})\s*(?:rs|rupees|rupaye)?\s*(?:ke andar|se kam|tak|ke niche)/.exec(t);
  if (price) s.maxPrice = Number(price[1]);
  const eta = /(\d{1,3})\s*-?\s*(?:min|mins|minutes|minute|minat)\b/.exec(t);
  if (eta) s.maxEta = Number(eta[1]);
  else if (/\b(?:half an hour|half hour|aadhe ghante)\b/.test(t)) s.maxEta = 30;
  else if (/\b(?:an|one|1) hour\b/.test(t)) s.maxEta = 60;

  if (/\b(less|not (?:so|too|that)|kam) (?:spicy|teekha|tikha|spice)\b|\bmilder\b/.test(t)) s.lessSpicy = true;
  else if (/\b(not spicy|no spice|mild|light|halka|bland)\b/.test(t)) s.maxSpice = /mild|not spicy|no spice|bland/.test(t) ? 1 : 2;
  else if (/\b(spicy|teekha|tikha|hot and|masaledar|chatpata)\b/.test(t)) s.minSpice = 3;
  if (/\b(cheaper|less expensive|sasta)\b/.test(t)) s.cheaper = true;

  // Restaurants: full name first, then "from X" that we cannot match.
  const named = [...restaurants.values()].filter((r) => t.includes(` ${r.name.toLowerCase()}`)).sort((a, b) => b.name.length - a.name.length)[0];
  if (named) { s.restaurantId = named.id; t = t.replace(named.name.toLowerCase(), " | "); }
  else {
    const from = /\bfrom (?!the\b|my\b|a\b|any)([a-z][a-z' ]*?(?: \d+)?)\s*(?:[,.?!|]|$)/.exec(t);
    if (from) { s.unknownRestaurant = from[1].trim().replace(/(?:^|\s)[a-z]/g, (c) => c.toUpperCase()); t = t.replace(from[0], " | "); }
  }

  s.cuisine = CUISINE_WORDS.find(([re]) => re.test(t))?.[1];
  s.dish = findDish(t);
  if (s.dish && s.cuisine && GENERIC.has(s.dish)) s.dish = undefined;
  if (s.dish === "masala") s.dish = undefined;

  const set = new RegExp(`\\b(?:make (?:it|that|them)|change (?:it|that) to|i want|kar do|only)\\s+${NUM}\\b(?!\\s*(?:min|rs|rupees))`).exec(t) ?? new RegExp(`\\b${NUM} (?:kar do|kardo|kar dena|of (?:them|those|that|it))\\b`).exec(t);
  const count = new RegExp(`\\b(?:for|order|get|add|x|send)\\s+(?:me\\s+)?${NUM}\\b(?!\\s*(?:min|rs|rupees|k?m\\b|star))`).exec(t)
    ?? new RegExp(`(?:^|\\s)${NUM} (?:plates?|portions?|servings?|people|log)\\b`).exec(t)
    ?? (s.dish ? new RegExp(`(?:^|\\s)${NUM} (?:\\w+ )?${s.dish.split(" ")[0]}`).exec(t) : null);
  if (set) { s.quantity = toNumber(set[1]); s.setQuantity = true; }
  else if (count) s.quantity = toNumber(count[1]);
  if (/\bdouble it\b/.test(t)) { s.quantity = 2; s.setQuantity = true; }

  s.swap = /\b(swap|replace|instead|change the|switch|badal|something else|another one|different one)\b/.test(t) || ((s.lessSpicy || s.cheaper) && !s.dish) || undefined;
  s.remove = /\b(remove|delete|drop|take out|hata)\b/.test(t) || undefined;
  s.clear = /\b(clear|empty) (?:my |the )?cart\b|\bstart over\b/.test(t) || undefined;
  s.track = /\b(track|where(?:'s| is) my|status|kahan|how long|when will)\b/.test(t) || undefined;
  s.cancel = /\bcancel\b/.test(t) || undefined;
  s.usual = /\b(usual|same as last|last time|again like|reorder|order again|phir se)\b/.test(t) || undefined;
  s.showCart = /\b(show|view|what'?s in|see) (?:my |the )?cart\b/.test(t) || undefined;
  s.anything = /\b(anything|whatever|surprise me|you (?:pick|choose|decide)|kuch bhi|recommend\w*|your choice)\b/.test(t) || undefined;
  s.addOn = /\b(add|also|too|as well|along with|plus|bhi)\b/.test(t) || undefined;
  const parts = t.split(/,|\band\b|\bplus\b|\baur\b|&/).flatMap((part) => {
    const dish = findDish(part);
    const n = new RegExp(`(?:^|\\s)${NUM}\\s`).exec(part)?.[1];
    return dish ? [{ dish, quantity: n ? toNumber(n) : 1 }] : [];
  });
  if (parts.length > 1) s.dishes = parts;
  const pick = /\b(?:option|number|no\.?|#)\s*(\d)\b/.exec(t)?.[1] ?? /^ (\d)[ .!]*$/.exec(t)?.[1];
  if (pick) s.pick = Number(pick);
  else if (/\b(first|pehla|closest)\b/.test(t)) s.pick = 1;
  else if (/\b(second one|second option|the second|doosra)\b/.test(t)) s.pick = 2;
  else if (/\b(third|teesra)\b/.test(t)) s.pick = 3;
  return s;
}

// ---------- The yes / no gate ----------
const YES = /^(?:yes|yeah|yep|yup|ya|ok|okay|sure|confirm(?:ed)?|place (?:it|the order|order|my order)|go ahead|do it|order it|sounds good|perfect|haa?n|haa?n ji|ji|theek hai|thik hai|kar do|book it|proceed)\b/;
const HEDGE = /\b(but|except|instead|change|swap|add|remove|make|without|no|not|don'?t|wait|hold|actually|first|if|nahi|mat|less|more|also|only|cancel|under|\d+)\b|\?/;
/** Fails closed: anything beyond a short plain yes is treated as "not yet". */
export function isYes(raw: string) {
  const t = raw.toLowerCase().replace(/[^\p{L}\p{N}?' ]/gu, " ").replace(/\s+/g, " ").trim();
  return YES.test(t) && !HEDGE.test(t) && t.split(" ").length <= 8;
}
export const isNo = (raw: string) =>
  /^\W*(no|nope|nah|nahi|don'?t|do not|stop|wait|not now|leave it|rehne do|mat karo)\b/i.test(raw) && raw.trim().split(/\s+/).length <= 4;

// ---------- Reply language ----------
const HINGLISH = /\b(kuch|hai|hain|nahi|nahin|mujhe|chahiye|karo|kardo|mein|andar|bhai|yaar|khana|khaana|khilao|bhejo|teekha|tikha|meetha|acha|accha|achha|aur|kya|bina|wala|dena|mera|haan|sasta|mangao|mungfali|bhook)\b/i;
/** Decided in code: told to "reply in the user's language", the model answered plain English in Hinglish. */
export function replyLanguage(messages: string[]): string {
  const last = messages.findLast((m) => /[\p{L}\p{M}]{3}/u.test(m)) ?? ""; // skip replies like "2"
  if (/[^\p{Script=Latin}\P{L}]/u.test(last)) return "the same language and script as the user's last message";
  return HINGLISH.test(last) ? "Hinglish (Hindi in Latin letters)" : "English";
}

// ---------- Ask or act? ----------
/**
 * Returns the one question to ask, or null to act.
 * Ask only when acting would mean guessing what the person wants to eat. A missing price or quantity has a
 * sensible default (budget, 1), so it is never worth a question. After one question we always act.
 */
export function questionFor(s: Signals, ctx: { cartItems: string[]; offers: number; alreadyAsked: boolean }): string | null {
  if (ctx.alreadyAsked) return null;
  const namesFood = s.dish || s.cuisine || s.restaurantId || s.unknownRestaurant;
  const edits = s.setQuantity || s.swap || s.remove || s.lessSpicy || s.cheaper;
  if (!ctx.cartItems.length && !ctx.offers && (s.remove || /\b(swap|replace)\b/i.test(s.text)))
    return "Your cart is empty, so there is nothing to change yet. What would you like to eat?";
  if (edits && !namesFood) {
    if (ctx.offers) return null;
    if (!ctx.cartItems.length) return s.setQuantity ? `${s.quantity} of what? Your cart is empty, so tell me a dish or a cuisine.` : "Your cart is empty, so there is nothing to change yet. What would you like to eat?";
    if (ctx.cartItems.length > 1) return `Which one: ${ctx.cartItems.join(" or ")}?`;
    return null;
  }
  const other = s.track || s.cancel || s.usual || s.showCart || s.clear || s.pick || s.anything;
  const narrows = s.minSpice !== undefined || s.maxSpice !== undefined || s.maxPrice || s.maxEta || s.diet || s.allergens.length;
  if (namesFood || other || narrows) return null;
  const wantsFood = /\b(order|food|hungry|eat|something|nice|good|tasty|lunch|dinner|breakfast|khana|khaana|bhook|kuch|get me|want)\b/i.test(s.text);
  return wantsFood ? "What are you in the mood for: something spicy, a light meal, biryani, South Indian, or a dessert?" : null;
}
