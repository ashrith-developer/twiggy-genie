// The safety rules. Pure functions, no I/O, no LLM: this file is the guardrail.
export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;

export class AppError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// ---------- Allergens ----------
export const TRACKED_ALLERGENS = ["dairy", "gluten", "tree_nut", "soy", "egg", "peanut", "shellfish", "fish"] as const;

// People say "milk", "prawns" or "nuts"; the dataset says dairy, shellfish, tree_nut.
const ALLERGEN_WORDS: Record<string, string[]> = {
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], doodh: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"],
  nut: ["peanut", "tree_nut"], peanut: ["peanut"], groundnut: ["peanut"], mungfali: ["peanut"], moongphali: ["peanut"],
  tree_nut: ["tree_nut"], treenut: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], pistachio: ["tree_nut"], kaju: ["tree_nut"],
  soy: ["soy"], soya: ["soy"], egg: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
  fish: ["fish"], seafood: ["fish", "shellfish"],
};

/** "Tree nuts" -> ["tree_nut"], "nuts" -> ["peanut","tree_nut"]. Unknown words are kept so we can warn about them. */
export function normaliseAllergens(input: string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!key) continue;
    const singular = key.replace(/s$/, "");
    for (const a of ALLERGEN_WORDS[key] ?? ALLERGEN_WORDS[singular] ?? [key]) out.add(a);
  }
  return [...out];
}

// The dataset lists no allergen for "Fish Fry". Names can only ADD allergens, never remove them.
const NAME_IMPLIES: [RegExp, string][] = [
  [/\bfish\b/i, "fish"], [/\b(prawn|crab|shrimp)\b/i, "shellfish"], [/\begg\b/i, "egg"],
  [/\bpeanut\b/i, "peanut"], [/\b(paneer|butter|custard|rasmalai)\b/i, "dairy"],
];
export function allergensOf(dish: { name: string; allergens: string[] }): string[] {
  const implied = NAME_IMPLIES.filter(([re]) => re.test(dish.name)).map(([, a]) => a);
  return [...new Set([...dish.allergens, ...implied])];
}

// ---------- Diet ----------
export function fitsDiet(dish: { veg_type: string; jain_friendly: boolean }, diet: Diet): boolean {
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg": return dish.veg_type === "veg";
    case "jain": return dish.veg_type === "veg" && dish.jain_friendly;
  }
}

/** What must hold for every dish in the order. Limits from the profile and the chat add up; none can be loosened. */
export interface Limits { diets: Diet[]; allergens: string[] }

/** Returns null when the dish is safe, otherwise the reason. */
export function dishProblem(dish: { name: string; allergens: string[]; veg_type: string; jain_friendly: boolean }, limits: Limits) {
  const hit = allergensOf(dish).filter((a) => limits.allergens.includes(a));
  if (hit.length) return { code: "ALLERGEN_BLOCKED", message: `${dish.name} contains ${hit.join(", ").replace("_", " ")}, which you avoid.` };
  const broken = limits.diets.find((d) => !fitsDiet(dish, d));
  if (broken) return { code: "DIET_BLOCKED", message: `${dish.name} does not fit a ${broken} diet.` };
  return null;
}

// ---------- Untrusted restaurant text ----------
// Restaurants write their own descriptions, so we treat them as hostile. Allow-list, not block-list:
// only a short plain "favourites" line passes. Anything else is replaced by text built from structured fields,
// so a prompt injection never reaches a model, ours or anyone else's.
const PLAIN_DESCRIPTION = /^[A-Za-z ]{3,30} favourites in [A-Za-z ]{3,20}, cooked fresh\.$/;
export function safeDescription(r: { description: string; cuisine: string; city: string }) {
  return PLAIN_DESCRIPTION.test(r.description)
    ? { description: r.description, description_withheld: false }
    : { description: `${r.cuisine} restaurant in ${r.city}.`, description_withheld: true };
}

/** Friends type their own names in group orders and those names reach the model: letters, digits, spaces only. */
export const safeName = (s: string) => s.replace(/[^\p{L}\p{N} ]/gu, "").trim().slice(0, 20);
