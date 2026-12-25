/** JSON request. Throws an Error with the server's message, which is written for people to read. */
export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? "The server did not answer. Try again."), { status: res.status });
  return data;
}

/** Sends a chat message and calls onEvent for each event as it streams in. */
export async function streamChat(message: string, onEvent: (e: any) => void) {
  const res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }) });
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error?.message ?? "Genie did not answer. Try again.");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split("\n\n"); // events end with a blank line; keep any unfinished tail
    buffer = parts.pop()!;
    for (const p of parts) if (p.startsWith("data: ")) onEvent(JSON.parse(p.slice(6)));
  }
}

export interface Me {
  name: string; email: string | null; city: string; address: string; diet: string; allergens: string[]; budget: number;
  options: { cities: string[]; diets: string[]; allergens: string[]; cuisines: string[] };
}
export interface Cart {
  restaurant: { id: string; name: string } | null;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; added_by: string }[];
  total: number; eta_minutes: number | null; budget: number; over_budget: boolean;
}
export interface Order {
  order_id: string; status: string; restaurant: { name: string }; total: number; eta_minutes: number; can_cancel: boolean;
  timeline: { status: string; at: string }[];
}
export const DIET_NAMES: Record<string, string> = { veg: "Vegetarian", jain: "Jain", eggetarian: "Vegetarian plus egg", nonveg: "Non-vegetarian" };
export const nice = (s: string) => { const t = s.replaceAll("_", " ").toLowerCase(); return t[0].toUpperCase() + t.slice(1); };
