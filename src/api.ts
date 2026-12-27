// REST API for the web app. Thin: validate input, call commerce.ts, return JSON.
import { randomBytes } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { Db } from "./db.ts";
import * as auth from "./auth.ts";
import * as shop from "./commerce.ts";
import { config } from "./config.ts";
import { CITIES, CUISINES } from "./catalog.ts";
import { AppError, DIETS, safeName, TRACKED_ALLERGENS } from "./rules.ts";
import { orderBus } from "./simulator.ts";
import { chatTurn, loadChat } from "./genie/agent.ts";

const COOKIE = "twiggy_session";
const text = (max: number) => z.string().trim().min(1).max(max);
const Diet = z.preprocess((v) => (typeof v === "string" ? v.toLowerCase().replace(/[^a-z]/g, "").replace("vegetarian", "veg") : v), z.enum(DIETS));
const ProfileBody = z.object({
  name: text(40).optional(), city: text(30), address: z.string().trim().max(200).optional(), diet: Diet,
  allergens: z.array(z.string().max(30)).max(15).default([]), budget: z.coerce.number().int().min(50).max(100_000).default(500),
});
const Login = z.object({ email: z.email().max(120), password: z.string().min(8, "Use at least 8 characters.").max(200) });
const Filters = z.object({
  query: z.string().max(80), cuisine: z.string().max(30), diet: Diet, veg_only: z.stringbool(), exclude_allergens: z.string().transform((s) => s.split(",")),
  min_spice: z.coerce.number(), max_spice: z.coerce.number(), max_price: z.coerce.number(), min_rating: z.coerce.number(),
  max_eta_minutes: z.coerce.number(), sort: z.enum(["best", "price", "eta", "rating"]), limit: z.coerce.number().int().min(1).max(20),
}).partial();
const ItemBody = z.object({
  dish_id: text(20), quantity: z.number().int().min(0).max(config.maxQuantity).optional(), mode: z.enum(["add", "set"]).optional(),
  replace_cart: z.boolean().optional(), added_by: z.string().max(20).optional(),
});

const STATUS: Record<string, number> = { NOT_FOUND: 404, BAD_LOGIN: 401, NOT_LOGGED_IN: 401, EMAIL_TAKEN: 409, BUSY: 409 };
const limiter = (perMinute: number) => rateLimit({
  windowMs: 60_000, limit: perMinute, standardHeaders: true, legacyHeaders: false,
  message: { error: { code: "SLOW_DOWN", message: "Too many requests. Try again in a minute." } },
});

const sse = (res: Response) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" }).flushHeaders();
  return (data: unknown) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };
};

export function apiRouter(db: Db, mcpUrl: string) {
  const api = express.Router();
  const readCookie = (req: Request) => new RegExp(`(?:^|; )${COOKIE}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1];
  const tokenOf = (req: Request) => /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? readCookie(req);
  const startSession = async (res: Response, userId: string) => {
    const token = await auth.issueToken(db, userId);
    // httpOnly: scripts cannot read it. sameSite lax: other sites cannot send it with a POST.
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: config.production, maxAge: config.sessionTtlMs });
    return token;
  };
  /** Wraps a handler that needs a logged-in user. */
  const asUser = (fn: (user: auth.User, req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    const user = await auth.userFromToken(db, tokenOf(req));
    if (!user) throw new AppError("NOT_LOGGED_IN", "Log in first.");
    const out = await fn(user, req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  };

  // ---------- Accounts ----------
  api.post("/auth/signup", limiter(10), async (req, res) => {
    const body = ProfileBody.extend(Login.shape).parse(req.body);
    await startSession(res, await auth.createUser(db, body, body));
    res.status(201).json({ ok: true });
  });
  api.post("/auth/login", limiter(10), async (req, res) => {
    const body = z.object({ email: z.string().max(120), password: z.string().max(200) }).parse(req.body);
    await startSession(res, await auth.login(db, body.email, body.password));
    res.json({ ok: true });
  });
  api.post("/auth/demo", limiter(10), async (_req, res) => { // a fresh throwaway user, so visitors can try Genie in one click
    await startSession(res, await auth.createUser(db, { name: "Guest", city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 500 }));
    res.status(201).json({ ok: true });
  });
  api.post("/auth/logout", async (req, res) => {
    const token = readCookie(req);
    if (token) await auth.revokeToken(db, token);
    res.clearCookie(COOKIE).json({ ok: true });
  });
  // Required by the brief: a fresh user with this profile, and a token that works on /mcp.
  api.post("/eval/token", limiter(120), async (req, res) => {
    const body = ProfileBody.extend({ city: text(30).default("Bengaluru"), diet: Diet.default("nonveg") }).parse(req.body ?? {});
    res.json({ token: await auth.issueToken(db, await auth.createUser(db, { ...body, name: body.name ?? "Eval user" })) });
  });

  api.get("/me", asUser(async (u) => ({ ...u, options: { cities: Object.keys(CITIES), diets: DIETS, allergens: TRACKED_ALLERGENS, cuisines: CUISINES } })));
  api.put("/me", asUser(async (u, req) => auth.updateProfile(db, u.id, { name: u.name, ...ProfileBody.parse(req.body) }).then(() => undefined)));
  api.post("/me/mcp-token", limiter(10), asUser(async (u) => ({ token: await auth.issueToken(db, u.id) })));

  // ---------- Commerce ----------
  api.get("/restaurants", asUser((u, req) => shop.searchFor(db, u, Filters.parse(req.query))));
  api.get("/restaurants/:id/menu", asUser((u, req) => shop.menuFor(db, u, String(req.params.id))));
  api.get("/cart", asUser((u) => shop.viewCart(db, u)));
  api.post("/cart/items", asUser((u, req) => shop.changeCart(db, u, ItemBody.parse(req.body))));
  api.delete("/cart", asUser(async (u) => { await shop.clearCart(db, u); return shop.viewCart(db, u); }));
  api.post("/orders/preview", asUser((u) => shop.previewOrder(db, u)));
  api.post("/orders", asUser((u, req) => shop.placeOrder(db, u, z.object({ confirmation_id: text(60) }).parse(req.body).confirmation_id)));
  api.get("/orders", asUser((u) => shop.pastOrders(db, u)));
  api.get("/orders/:id", asUser((u, req) => shop.getOrder(db, u, String(req.params.id))));
  api.post("/orders/:id/cancel", asUser((u, req) => shop.cancelOrder(db, u, String(req.params.id))));

  // Live order updates, pushed.
  api.get("/events", asUser(async (u, req, res) => {
    const send = sse(res);
    const listen = async (e: { order_id: string }) => {
      try { send({ type: "order", order: await shop.getOrder(db, u, e.order_id) }); } catch (err) { console.error("events:", (err as Error).message); }
    };
    const cartChanged = async () => send({ type: "cart", cart: await shop.viewCart(db, u) }); // a friend added something
    orderBus.on(u.id, listen).on(`cart:${u.id}`, cartChanged);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 25_000);
    req.on("close", () => { clearInterval(beat); orderBus.off(u.id, listen).off(`cart:${u.id}`, cartChanged); });
  }));

  // ---------- Genie ----------
  const busy = new Set<string>(); // one turn at a time per user
  api.get("/chat", asUser(async (u) => ({ history: (await loadChat(db, u.id)).history })));
  api.delete("/chat", asUser(async (u) => { await db.q("DELETE FROM chats WHERE user_id=$1", [u.id]); }));
  api.post("/chat", limiter(30), asUser(async (u, req, res) => {
    const { message } = z.object({ message: text(1000) }).parse(req.body);
    if (busy.has(u.id)) throw new AppError("BUSY", "Genie is still answering your last message.");
    busy.add(u.id);
    const send = sse(res);
    try {
      await chatTurn(db, u, message, { mcpUrl, token: tokenOf(req)!, emit: send });
    } catch (e) {
      console.error("chat failed:", e);
      send({ type: "error", message: "Genie hit a problem. Try again." });
    } finally {
      busy.delete(u.id);
      res.end();
    }
  }));

  // ---------- Group orders: friends add to the host's cart from a link, no account needed ----------
  // The host's diet and allergens still rule the whole bag, because items go through the same changeCart().
  api.post("/group", asUser(async (u) => {
    if (!(await shop.viewCart(db, u)).items.length) throw new AppError("EMPTY_CART", "Add a dish first, so friends know which restaurant it is.");
    const code = randomBytes(9).toString("base64url");
    await db.q("INSERT INTO group_links VALUES ($1,$2,$3)", [code, u.id, new Date(Date.now() + 3 * 3600_000)]);
    return { code };
  }));
  const hostOf = async (code: string) => {
    const [host] = await db.q<auth.User>("SELECT u.* FROM group_links g JOIN users u ON u.id=g.user_id WHERE g.code=$1 AND g.expires_at > now()", [code]);
    if (!host) throw new AppError("NOT_FOUND", "This group link has expired.");
    return host;
  };
  const groupView = async (host: auth.User) => {
    const cart = await shop.viewCart(db, host);
    if (!cart.restaurant) return { host: host.name, restaurant: null, items: [], menu: [] };
    const { dishes } = await shop.menuFor(db, host, cart.restaurant.id);
    return { // names and dishes only: not the host's address, budget or allergens
      host: host.name, restaurant: cart.restaurant, total: cart.total,
      items: cart.items.map(({ dish_id, name, quantity, added_by }) => ({ dish_id, name, quantity, added_by })),
      menu: dishes.filter((d) => d.safe_for_you).map(({ id, name, price, veg_type, spice_level, allergens }) => ({ id, name, price, veg_type, spice_level, allergens })),
    };
  };
  api.get("/group/:code", limiter(60), async (req, res) => { res.json(await groupView(await hostOf(String(req.params.code)))); });
  api.post("/group/:code/items", limiter(30), async (req, res) => {
    const host = await hostOf(String(req.params.code));
    const body = z.object({ name: text(40), dish_id: text(20), quantity: z.number().int().min(0).max(5) }).parse(req.body);
    const added_by = safeName(body.name);
    if (!added_by) throw new AppError("BAD_NAME", "Enter your name using letters or numbers.");
    const { restaurant } = await shop.viewCart(db, host);
    if (!restaurant) throw new AppError("ORDER_CLOSED", "The host has already ordered or emptied the cart.");
    await shop.changeCart(db, host, { dish_id: body.dish_id, quantity: body.quantity, mode: "set", added_by });
    orderBus.emit(`cart:${host.id}`);
    res.json(await groupView(host));
  });

  api.use((_req, _res) => { throw new AppError("NOT_FOUND", "No such endpoint."); });
  api.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof AppError) return void res.status(STATUS[err.code] ?? 422).json({ error: { code: err.code, message: err.message, ...err.details } });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: { code: "BAD_REQUEST", message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" ") } });
    if ((err as any)?.type?.startsWith?.("entity.")) return void res.status(400).json({ error: { code: "BAD_REQUEST", message: "The body is not valid JSON." } });
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong on our side." } });
  });
  return api;
}
