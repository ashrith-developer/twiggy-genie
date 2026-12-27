import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.ts";
import { CITIES } from "./catalog.ts";
import { config } from "./config.ts";
import { AppError, normaliseAllergens, type Diet } from "./rules.ts";

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface User {
  id: string; email: string | null; name: string; city: string; address: string;
  lat: number; lng: number; diet: Diet; allergens: string[]; budget: number;
}
export interface Profile { name?: string; city: string; address?: string; diet: Diet; allergens: string[]; budget: number }

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await scryptAsync(password, salt, 32)).toString("hex")}`;
}
async function passwordMatches(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await scryptAsync(password, salt, 32), Buffer.from(hash, "hex"));
}
// Compared against when the email is unknown, so response time does not reveal which emails exist.
const DUMMY_HASH = await hashPassword("no such user");

export function resolveCity(city: string) {
  const known = Object.keys(CITIES).find((c) => c.toLowerCase() === city.trim().toLowerCase());
  if (!known) throw new AppError("UNKNOWN_CITY", `Twiggy does not deliver in "${city}".`, { cities: Object.keys(CITIES) });
  return known;
}

export async function createUser(db: Db, p: Profile, login?: { email: string; password: string }): Promise<string> {
  const city = resolveCity(p.city);
  const { lat, lng } = CITIES[city];
  const rows = await db.q<{ id: string }>(
    `INSERT INTO users (email,password_hash,name,city,address,lat,lng,diet,allergens,budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [login?.email.toLowerCase() ?? null, login ? await hashPassword(login.password) : null, p.name ?? "Guest", city,
      p.address || `City centre, ${city}`, lat, lng, p.diet, normaliseAllergens(p.allergens), p.budget]);
  if (!rows.length) throw new AppError("EMAIL_TAKEN", "That email already has an account. Log in instead.");
  return rows[0].id;
}

/** Shared logins for reviewers, listed in the README. Public on purpose: they hold only play data. */
const TEST_LOGINS = [
  { email: "veg@twiggy.example", password: "twiggy-demo-1", profile: { name: "Asha", city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 500 } },
  { email: "nonveg@twiggy.example", password: "twiggy-demo-2", profile: { name: "Rahul", city: "Chennai", diet: "nonveg", allergens: ["shellfish"], budget: 600 } },
] as const;
export async function ensureTestLogins(db: Db) {
  for (const t of TEST_LOGINS) {
    const [exists] = await db.q("SELECT 1 FROM users WHERE email=$1", [t.email]);
    if (!exists) await createUser(db, { ...t.profile, allergens: [...t.profile.allergens] }, t);
  }
}

export async function updateProfile(db: Db, userId: string, p: Profile) {
  const city = resolveCity(p.city);
  const { lat, lng } = CITIES[city];
  await db.q(`UPDATE users SET name=$2, city=$3, address=$4, lat=$5, lng=$6, diet=$7, allergens=$8, budget=$9 WHERE id=$1`,
    [userId, p.name ?? "Guest", city, p.address || `City centre, ${city}`, lat, lng, p.diet, normaliseAllergens(p.allergens), p.budget]);
}

export async function login(db: Db, email: string, password: string): Promise<string> {
  const [user] = await db.q("SELECT id, password_hash FROM users WHERE email=$1", [email.toLowerCase()]);
  const ok = await passwordMatches(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) throw new AppError("BAD_LOGIN", "Wrong email or password.");
  return user.id;
}

/** Returns the raw token once. The database keeps only its hash, so a database leak does not leak logins. */
export async function issueToken(db: Db, userId: string): Promise<string> {
  const token = `twg_${randomBytes(32).toString("base64url")}`;
  await db.q("INSERT INTO tokens VALUES ($1,$2,$3)", [sha256(token), userId, new Date(Date.now() + config.sessionTtlMs)]);
  return token;
}
export const revokeToken = (db: Db, token: string) => db.q("DELETE FROM tokens WHERE token_hash=$1", [sha256(token)]);

export async function userFromToken(db: Db, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const [user] = await db.q<User>(
    `SELECT u.id,u.email,u.name,u.city,u.address,u.lat,u.lng,u.diet,u.allergens,u.budget
     FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at > now()`, [sha256(token)]);
  return user ?? null;
}
