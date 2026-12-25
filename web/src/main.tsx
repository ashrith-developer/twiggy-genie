import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/baloo-2/600.css";
import "@fontsource/baloo-2/700.css";
import "@fontsource/mukta/400.css";
import "@fontsource/mukta/600.css";
import "./style.css";
import { api, DIET_NAMES, type Cart, type Me } from "./api.ts";
import { Welcome } from "./Welcome.tsx";
import { ProfileDialog, ConnectDialog } from "./Dialogs.tsx";
import { Chat } from "./Chat.tsx";
import { Bill } from "./Bill.tsx";
import { Group } from "./Group.tsx";

function App() {
  const [me, setMe] = useState<Me | null | undefined>(); // undefined = still checking
  const [cart, setCart] = useState<Cart | null>(null);
  const [dialog, setDialog] = useState<"profile" | "connect" | null>(null);
  const load = () => api<Me>("/me").then(setMe, () => setMe(null));
  useEffect(() => { load(); }, []);
  useEffect(() => { if (me) api<Cart>("/cart").then(setCart, () => {}); }, [me]);

  if (me === undefined) return <p className="loading" role="status">Loading…</p>;
  if (!me) return <Welcome onDone={load} />;
  const avoids = me.allergens.length ? `no ${me.allergens.map((a) => a.replace("_", " ")).join(", ")}` : "no allergies";
  return (
    <div className="app">
      <header>
        <h1>Twiggy</h1>
        <button className="profile-chip" onClick={() => setDialog("profile")}>
          {DIET_NAMES[me.diet]}, {avoids}, ₹{me.budget} in {me.city}
        </button>
        <nav>
          <button className="plain" onClick={() => setDialog("connect")}>Use in Claude or Cursor</button>
          <button className="plain" onClick={() => api("/auth/logout", "POST").then(() => { setCart(null); setMe(null); })}>Log out</button>
        </nav>
      </header>
      <Chat me={me} setCart={setCart} />
      <Bill cart={cart} setCart={setCart} />
      {dialog === "profile" && <ProfileDialog me={me} close={() => setDialog(null)} onSaved={load} />}
      {dialog === "connect" && <ConnectDialog close={() => setDialog(null)} />}
    </div>
  );
}

const group = /^\/g\/([\w-]+)$/.exec(location.pathname);
createRoot(document.getElementById("root")!).render(group ? <Group code={group[1]} /> : <App />);
