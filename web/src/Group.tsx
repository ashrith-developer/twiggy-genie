import { useEffect, useState } from "react";
import { api } from "./api.ts";

interface GroupCart {
  host: string; restaurant: { name: string } | null; total?: number;
  items: { dish_id: string; name: string; quantity: number; added_by: string }[];
  menu: { id: string; name: string; price: number; veg_type: string; allergens: string[] }[];
}

/** What a friend sees after opening a shared link. No account needed. */
export function Group({ code }: { code: string }) {
  const [cart, setCart] = useState<GroupCart | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const load = () => api<GroupCart>(`/group/${code}`).then(setCart, (e) => setError(e.message));
    load();
    const timer = setInterval(load, 8000);
    return () => clearInterval(timer);
  }, [code]);
  const mine = (id: string) => cart?.items.find((i) => i.dish_id === id && i.added_by === name.trim())?.quantity ?? 0;
  const set = (dish_id: string, quantity: number) => {
    setError("");
    if (!name.trim()) return setError("Enter your name first, so everyone knows whose dish it is.");
    api<GroupCart>(`/group/${code}/items`, "POST", { name, dish_id, quantity }).then(setCart, (e) => setError(e.message));
  };
  if (!cart) return <main className="group"><h1>Twiggy</h1><p role="status">{error || "Loading…"}</p></main>;
  return (
    <main className="group">
      <h1>{cart.restaurant ? `${cart.host} is ordering from ${cart.restaurant.name}` : `${cart.host}'s order is closed`}</h1>
      {!cart.restaurant && <p>It was placed or emptied. Ask {cart.host} for a new link.</p>}
      {cart.restaurant && <>
        <label>Your name<input value={name} maxLength={20} onChange={(e) => setName(e.target.value)} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <p>{cart.items.map((i) => `${i.quantity} × ${i.name}${i.added_by ? ` (${i.added_by})` : ""}`).join(", ")}. Total ₹{cart.total}.</p>
        <p>This menu only shows dishes that are safe for {cart.host}. Check the allergens for yourself.</p>
        <ul className="menu">
          {cart.menu.map((d) => (
            <li key={d.id}>
              <span className={`mark ${d.veg_type}`} role="img" aria-label={d.veg_type} />
              <div><span>{d.name}</span><small>{d.allergens.length ? `Contains ${d.allergens.join(", ").replace("_", " ")}` : "No listed allergens"}</small></div>
              <span className="amount">₹{d.price}</span>
              <span className="quantity">
                <button aria-label={`One less ${d.name}`} disabled={!mine(d.id)} onClick={() => set(d.id, mine(d.id) - 1)}>−</button>
                <span>{mine(d.id)}</span>
                <button aria-label={`One more ${d.name}`} disabled={mine(d.id) >= 5} onClick={() => set(d.id, mine(d.id) + 1)}>+</button>
              </span>
            </li>
          ))}
        </ul>
      </>}
    </main>
  );
}
