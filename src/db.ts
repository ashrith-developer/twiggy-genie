// One small interface over two Postgres engines:
//  - `pg` against DATABASE_URL (Neon) in production
//  - PGlite (Postgres compiled to WASM) for local dev and tests, so nothing needs installing
import { readFileSync } from "node:fs";
import pg from "pg";
import { config } from "./config.ts";

export type Query = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;
export interface Db {
  q: Query;
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE,                       -- null for eval and demo users
  password_hash text,
  name text NOT NULL,
  city text NOT NULL,
  address text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL DEFAULT '{}',
  budget int NOT NULL CHECK (budget > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tokens (        -- web sessions and MCP bearer tokens; only the hash is stored
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
  description text NOT NULL, lat double precision NOT NULL, lng double precision NOT NULL,
  rating real NOT NULL, open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL
);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id), name text NOT NULL,
  veg_type text NOT NULL, jain_friendly boolean NOT NULL, spice_level int NOT NULL,
  allergens text[] NOT NULL, price int NOT NULL, prep_minutes int NOT NULL, rating real NOT NULL
);
CREATE TABLE IF NOT EXISTS carts (         -- exactly one cart per user
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text REFERENCES restaurants(id),
  extra_allergens text[] NOT NULL DEFAULT '{}',  -- limits stated for this order only
  extra_diets text[] NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id uuid NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL DEFAULT '',       -- friend's name in a group order
  quantity int NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (user_id, dish_id, added_by)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL,                 -- the exact cart the user was shown
  stage int NOT NULL,                      -- 1 = first yes, 2 = second yes (high value)
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  confirmation_id text NOT NULL UNIQUE REFERENCES confirmations(id),
  status text NOT NULL,
  total int NOT NULL, address text NOT NULL, eta_minutes int NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_by_user ON orders(user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS order_items (   -- name and price are snapshots
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL, name text NOT NULL, price int NOT NULL, quantity int NOT NULL,
  PRIMARY KEY (order_id, dish_id, added_by)
);
CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status text NOT NULL, at timestamptz NOT NULL,
  PRIMARY KEY (order_id, status)
);
CREATE TABLE IF NOT EXISTS chats (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS group_links (
  code text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);`;

async function connect(): Promise<Db> {
  if (config.databaseUrl) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });
    pool.on("error", (e) => console.error("idle database client error:", e.message)); // Neon closes idle connections
    return {
      q: async (sql, params) => (await pool.query(sql, params)).rows,
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const out = await fn(async (sql, params) => (await client.query(sql, params)).rows as any);
          await client.query("COMMIT");
          return out;
        } catch (e) {
          await client.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = await PGlite.create(config.pgliteDir);
  return {
    q: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) => lite.transaction((t) => fn(async (sql, params) => (await t.query(sql, params as any[])).rows as any)),
    close: () => lite.close(),
  };
}

const readJson = (file: string) => readFileSync(new URL(`../data/${file}`, import.meta.url), "utf8");

export async function openDb(): Promise<Db> {
  const db = await connect();
  for (const statement of SCHEMA.replace(/--.*$/gm, "").split(";").filter((s) => s.trim())) await db.q(statement);
  const [{ n }] = await db.q<{ n: number }>("SELECT count(*)::int AS n FROM dishes");
  if (n === 0) {
    // Seed from the provided dataset, keeping its ids.
    await db.tx(async (q) => {
      await q(`INSERT INTO restaurants SELECT id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band
               FROM json_populate_recordset(null::restaurants, $1::json)`, [readJson("restaurants.json")]);
      await q(`INSERT INTO dishes SELECT id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating
               FROM json_populate_recordset(null::dishes, $1::json)`, [readJson("dishes.json")]);
    });
  }
  return db;
}
