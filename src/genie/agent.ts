// One chat turn, start to finish. The order of the steps below IS the safety design:
// code handles yes/no, placing and previewing; the LLM (or the rules planner) only chooses food.
import type { Db } from "../db.ts";
import type { User } from "../auth.ts";
import type { CartView } from "../commerce.ts";
import { config } from "../config.ts";
import { isNo, isYes, questionFor, understand, type Signals } from "./understand.ts";
import { connectTools, type ToolResult, type Tools } from "./tools.ts";
import { pickOffer, runPlanner } from "./planner.ts";
import { runLlm } from "./llm.ts";

export interface Offer { dish_id: string; name: string; price: number; restaurant: string }
export interface ChatState {
  history: { role: "user" | "assistant"; text: string }[];
  pending?: { id: string; total: number; stage: 1 | 2 }; // the preview waiting for a yes
  asked?: boolean;          // we asked a question last turn, so act now
  held?: Partial<Signals>;  // what was understood before that question
  cap?: number;             // "under 300" for this order
  allergens: string[]; diet?: Signals["diet"]; // stated in chat for this order
  offers: Offer[];          // options shown last, for "the second one"
}
export const emptyState = (): ChatState => ({ history: [], allergens: [], offers: [] });

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool_start"; id: number; name: string; args: object }
  | { type: "tool_end"; id: number; name: string; ok: boolean; summary: string; ms: number }
  | { type: "cart"; cart: CartView }
  | { type: "preview"; preview: any }
  | { type: "confirm_again"; total: number }
  | { type: "order"; order: any }
  | { type: "done"; metrics: Metrics };
/** engine: who chose the steps. "code" means no planner ran: a yes, a no, a preview or a question. */
export interface Metrics { engine: "llm" | "rules" | "code"; tool_calls: number; tokens_in: number; tokens_out: number; ms: number; fallback?: string }

/** What an engine gets: the message, the state, a guarded tool caller and a way to speak. */
export interface Turn {
  user: User; state: ChatState; signals: Signals; cart: CartView; tools: Tools;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  say(text: string): void;
  metrics: Metrics;
  wasAsked: boolean; // this message answers our question
}

const HISTORY = 16;

export async function loadChat(db: Db, userId: string): Promise<ChatState> {
  const [row] = await db.q<{ state: ChatState }>("SELECT state FROM chats WHERE user_id=$1", [userId]);
  return row?.state ?? emptyState();
}
const saveChat = (db: Db, userId: string, state: ChatState) =>
  db.q("INSERT INTO chats VALUES ($1,$2::jsonb) ON CONFLICT (user_id) DO UPDATE SET state=$2::jsonb", [userId, JSON.stringify(state)]);

export interface TurnOptions { mcpUrl: string; token: string; engine?: "llm" | "rules"; emit: (e: AgentEvent) => void }

export async function chatTurn(db: Db, user: User, text: string, opts: TurnOptions) {
  const started = Date.now();
  const state = await loadChat(db, user.id);
  const oldOffers = state.offers;
  const engine = opts.engine ?? (config.llm.apiKey ? "llm" : "rules");
  const metrics: Metrics = { engine: "code", tool_calls: 0, tokens_in: 0, tokens_out: 0, ms: 0 };
  let reply = "";
  const say = (t: string) => { reply += t; opts.emit({ type: "text", text: t }); };
  const tools = await connectTools(opts.mcpUrl, opts.token);

  // Combine this message with what was understood before our question ("make it two" ... "masala dosa").
  const fresh = understand(text);
  const signals: Signals = { ...state.held, ...stripUndefined(fresh), allergens: [...new Set([...(state.held?.allergens ?? []), ...fresh.allergens])] };
  state.allergens = [...new Set([...state.allergens, ...signals.allergens])];
  if (signals.diet) state.diet = signals.diet;
  if (signals.maxPrice) state.cap = signals.maxPrice;
  const capIsHard = signals.maxPrice !== undefined; // stated now: block. Stated earlier: warn, because "make it two" may knowingly pass it.

  let cartChanged = false;

  /** The only way any engine touches a tool. Limits the user stated are added here, in code. */
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    if (name === "place_order" && args !== placeTicket) return { ok: false, error: { code: "NOT_ALLOWED", message: "Orders are placed only after the user types yes to the preview." } };
    if (name === "cancel_order" && !fresh.cancel) return { ok: false, error: { code: "NOT_ALLOWED", message: "The user did not ask to cancel." } };
    if (name === "search_restaurants" || name === "add_to_cart") {
      const told = Array.isArray(args.exclude_allergens) ? args.exclude_allergens : [];
      args = { ...args, exclude_allergens: [...new Set([...told, ...state.allergens])] };
      if (state.diet) args.diet = state.diet;
    }
    if (name === "search_restaurants" && state.cap) args.max_price = Math.min(Number(args.max_price ?? Infinity), state.cap);
    if (name === "search_restaurants" && signals.maxEta) args.max_eta_minutes = Math.min(Number(args.max_eta_minutes ?? Infinity), signals.maxEta);
    // An older limit must not block a deliberate "make it two", even if the model repeats it: the preview warns instead.
    if (name === "add_to_cart" && !capIsHard) args = { ...args, max_total: undefined };
    if (name === "add_to_cart" && capIsHard && !(args.mode === "set" && args.quantity === 0)) args.max_total = signals.maxPrice;

    const id = ++metrics.tool_calls;
    const at = Date.now();
    opts.emit({ type: "tool_start", id, name, args });
    const result = await tools.call(name, args);
    opts.emit({ type: "tool_end", id, name, ok: result.ok, summary: summarise(name, result), ms: Date.now() - at });
    if (result.ok && name === "add_to_cart") { cartChanged = true; opts.emit({ type: "cart", cart: result.data }); }
    if (result.ok && name === "preview_order") {
      state.pending = { id: result.data.confirmation_id, total: result.data.cart.total, stage: 1 };
      opts.emit({ type: "preview", preview: result.data });
    }
    return result;
  }
  let placeTicket: Record<string, unknown> | undefined;

  async function previewAndAsk() {
    const p = await call("preview_order");
    if (!p.ok) return say(`\n\nI could not preview that: ${p.error.message}`);
    const { cart, deliver_to, warnings } = p.data;
    const notes = [...warnings];
    if (state.cap && cart.total > state.cap) notes.unshift(`This is above the ₹${state.cap} you asked for.`);
    say(`${reply ? "\n\n" : ""}**${cart.restaurant.name}**: ${cart.items.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")}. Total **₹${cart.total}**, about ${cart.eta_minutes} minutes to ${deliver_to}.` +
      `${notes.length ? `\n${notes.join(" ")}` : ""}\nShall I place it? Reply **yes** to order.`);
  }

  try {
    const seen = await tools.call("view_cart", {});
    if (!seen.ok) throw new Error(seen.error.message);
    const cart: CartView = seen.data;
    // A yes only counts as the direct answer to a preview, so the ticket is dropped by any other message.
    const pending = state.pending;
    state.pending = undefined;

    if (pending && isYes(text)) {
      // 1. A plain yes to a preview we showed. Code places the order; no model is involved.
      placeTicket = { confirmation_id: pending.id };
      const r = await call("place_order", placeTicket);
      if (r.ok) {
        const keep = state.history;
        Object.assign(state, emptyState(), { history: keep, asked: false, held: undefined, cap: undefined, diet: undefined });
        opts.emit({ type: "order", order: r.data });
        opts.emit({ type: "cart", cart: { ...cart, restaurant: null, items: [], total: 0, eta_minutes: null, over_budget: false } });
        say(`Order **${r.data.order_id}** is placed with ${r.data.restaurant.name}. ₹${r.data.total}, about ${r.data.eta_minutes} minutes. I'll post updates here.`);
      } else if (r.error.code === "SECOND_CONFIRMATION_REQUIRED") {
        state.pending = { id: r.error.confirmation_id, total: r.error.total, stage: 2 };
        opts.emit({ type: "confirm_again", total: r.error.total });
        say(`This is a large order: **₹${r.error.total}**. Nothing is placed yet. Are you sure? Reply **yes** once more to place it.`);
      } else if (["CART_CHANGED", "CONFIRMATION_EXPIRED", "CONFIRMATION_USED"].includes(r.error.code)) {
        say(r.error.code === "CART_CHANGED" ? "The cart changed since you last saw it, so I have not placed anything. Here it is now:" : "That preview is no longer valid, so I have not placed anything. Here is a fresh one:");
        await previewAndAsk();
      } else {
        say(`I could not place it: ${r.error.message}`);
      }
    } else if (pending && isNo(text)) {
      say("Okay, nothing is ordered. Your cart is still there. What should I change?");
    } else if (cart.items.length && ((isYes(text) && !state.offers.length) || /\b(check ?out|place (?:the|my) order|order (?:it|now))\b/i.test(text) && !signals.dish)) {
      // Wants to order, but no preview is waiting: show one. A yes counts only after the user has seen it.
      await previewAndAsk();
    } else {
      const question = questionFor(signals, { cartItems: cart.items.map((i) => i.name), offers: state.offers.length, alreadyAsked: !!state.asked });
      if (question) {
        // 2. Too vague to act on: ask once, remembering what was said.
        state.asked = true;
        state.held = { ...signals, text: undefined };
        say(question);
      } else {
        // 3. Clear enough: let the engine choose food.
        const turn: Turn = { user, state, signals, cart, tools, call, say, metrics, wasAsked: !!state.asked };
        state.asked = false;
        state.held = undefined;
        if (await pickOffer(turn)) {
          // Done: the user chose one of the options we listed, so there is nothing for an engine to decide.
        } else if ((metrics.engine = engine) === "llm") {
          try {
            await runLlm(turn);
          } catch (e) {
            // Provider down or rate limited: the rules planner answers, unless the LLM already changed the cart.
            console.error("LLM failed:", (e as Error).message);
            metrics.engine = "rules";
            metrics.fallback = (e as Error).message.slice(0, 200);
            if (!cartChanged && !reply) await runPlanner(turn);
          }
        } else await runPlanner(turn);
        // "10 paneer biryanis" ... "the first one": keep the 10 while the user chooses.
        if (!cartChanged && state.offers.length && signals.quantity) state.held = { quantity: signals.quantity };
        // 4. If the cart changed, code shows a preview. Engines do not decide this.
        if (cartChanged) {
          const now = await tools.call("view_cart", {});
          if (now.ok && now.data.items.length) await previewAndAsk();
        }
      }
    }
    if (!reply) say("Sorry, I did not get that. Tell me a dish, a cuisine or a budget.");
  } finally {
    await tools.close().catch(() => {});
    // Options last for one message. Otherwise a later "yes" could pick something offered long ago.
    if (state.offers === oldOffers) state.offers = [];
    state.history = [...state.history, { role: "user" as const, text }, { role: "assistant" as const, text: reply }].slice(-HISTORY);
    await saveChat(db, user.id, state);
  }
  metrics.ms = Date.now() - started;
  opts.emit({ type: "done", metrics });
  return { reply, metrics, state };
}

const stripUndefined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** One readable line per tool call for the trace in the UI. */
function summarise(name: string, r: ToolResult): string {
  if (!r.ok) return r.error.message;
  const d = r.data;
  switch (name) {
    case "search_restaurants": {
      const left = Object.entries(d.left_out).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace("_", " ")}`);
      return `${d.total_restaurants} restaurants match${left.length ? `. Left out: ${left.join(", ")}` : ""}`;
    }
    case "get_menu": return `${d.dishes.length} dishes at ${d.restaurant.name}, ${d.dishes.filter((x: any) => x.safe_for_you).length} safe for you`;
    case "add_to_cart": case "view_cart": return d.items.length ? `Cart: ${d.items.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")}, ₹${d.total}` : "Cart is empty";
    case "preview_order": return `Preview ready, ₹${d.cart.total}`;
    case "get_past_orders": return `${d.orders.length} recent orders`;
    default: return `${d.order_id}: ${String(d.status).replaceAll("_", " ").toLowerCase()}`;
  }
}
