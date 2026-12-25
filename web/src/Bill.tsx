import { useState } from "react";
import { api, type Cart } from "./api.ts";

/** The live cart, drawn as the pink carbon copy of a restaurant bill. */
export function Bill({ cart, setCart }: { cart: Cart | null; setCart: (c: Cart) => void }) {
  const [open, setOpen] = useState(false); // phones only: the bill folds into a bar
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const items = cart?.items ?? [];
  const act = async (fn: () => Promise<void>) => { setError(""); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const setQuantity = (i: Cart["items"][number], quantity: number) =>
    act(async () => setCart(await api<Cart>("/cart/items", "POST", { dish_id: i.dish_id, quantity, mode: "set", added_by: i.added_by })));
  const share = () => act(async () => {
    const { code } = await api<{ code: string }>("/group", "POST");
    const url = `${location.origin}/g/${code}`;
    setLink(url);
    await navigator.clipboard?.writeText(url).catch(() => {});
  });
  const count = items.reduce((n, i) => n + i.quantity, 0);
  return (
    <aside className={`bill ${open ? "open" : ""}`} aria-label="Your cart">
      <button className="bill-bar" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{count ? `${count} in your cart` : "Your cart is empty"}</span><span>₹{cart?.total ?? 0}</span>
      </button>
      <div className="slip">
        <h2>{cart?.restaurant?.name ?? "Your cart"}</h2>
        {!items.length && <p>Nothing here yet. Tell Genie what you want and it shows up on this bill.</p>}
        <ul>
          {items.map((i) => (
            <li key={i.dish_id + i.added_by}>
              <div><span>{i.name}</span>{i.added_by && <small>added by {i.added_by}</small>}</div>
              <span className="quantity">
                <button aria-label={`One less ${i.name}`} onClick={() => setQuantity(i, i.quantity - 1)}>−</button>
                <span aria-live="polite">{i.quantity}</span>
                <button aria-label={`One more ${i.name}`} onClick={() => setQuantity(i, i.quantity + 1)}>+</button>
              </span>
              <span className="amount">₹{i.line_total}</span>
            </li>
          ))}
        </ul>
        {items.length > 0 && <>
          <p className="total"><span>Total</span><span>₹{cart!.total}</span></p>
          <p>Arrives in about {cart!.eta_minutes} minutes.{cart!.over_budget && ` Above your usual ₹${cart!.budget}.`}</p>
          <button onClick={share}>Order with friends</button>
          {link && <label>Friends can add dishes with this link for 3 hours<input readOnly value={link} onFocus={(e) => e.target.select()} /></label>}
        </>}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </aside>
  );
}
