import { useEffect, useRef, useState, type Dispatch, type FormEvent } from "react";
import { api, nice, streamChat, type Cart, type Me, type Order } from "./api.ts";
import { useVoice } from "./useVoice.ts";

interface Step { id: number; name: string; done?: boolean; ok?: boolean; summary?: string; ms?: number }
interface Message {
  role: "user" | "genie"; text: string; steps: Step[];
  confirm?: number;  // rupees waiting for a yes
  order?: Order; engine?: string; failed?: boolean;
}
const STEP_NAMES: Record<string, string> = {
  search_restaurants: "Searched dishes", get_menu: "Read the menu", add_to_cart: "Changed the cart", view_cart: "Checked the cart",
  preview_order: "Prepared the preview", place_order: "Placed the order", track_order: "Checked the order", cancel_order: "Cancelled the order", get_past_orders: "Looked at past orders",
};
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

/** Suggestions follow the clock in India. */
function ideas(me: Me): [string, string[]] {
  const hour = Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date()));
  const jain = me.diet === "jain" ? "jain " : "";
  if (hour >= 5 && hour < 11) return ["Good morning. Breakfast?", [`${jain}idli sambar`, "rava upma under ₹300", "something light in 30 minutes"]];
  if (hour >= 11 && hour < 16) return ["Lunch time. What sounds good?", ["veg thali", `something spicy under ₹300 in 30 minutes`, `a light ${jain}lunch`]];
  if (hour >= 16 && hour < 19) return ["Evening snack?", ["street food under ₹150", "sprouts chaat", "kuch teekha, 200 ke andar"]];
  return [hour >= 19 && hour < 23 ? "Dinner time. What sounds good?" : "Late night craving?", ["dal makhani and jeera rice", "something spicy under ₹300 in 30 minutes", "a dessert under ₹150"]];
}

/** Bold and line breaks only. React escapes everything else, so replies cannot inject HTML. */
const rich = (text: string) => text.split(/(\*\*[^*]+\*\*)/).map((p, i) => (p.startsWith("**") && p.endsWith("**") ? <strong key={i}>{p.slice(2, -2)}</strong> : p));

export function Chat({ me, setCart }: { me: Me; setCart: Dispatch<Cart> }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const voice = useVoice((heard) => void send(heard));
  const [greeting, suggestions] = ideas(me);

  useEffect(() => {
    api("/chat").then(({ history }) => setMessages((now) => now.length ? now : history.map((m: any) => ({ role: m.role === "user" ? "user" : "genie", text: m.text, steps: [] }))), () => {});
  }, []);
  // Live updates pushed by the server: order status, and dishes added by friends.
  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onmessage = (e) => {
      const event = JSON.parse(e.data);
      if (event.type === "cart") return setCart(event.cart);
      const order: Order = event.order;
      setMessages((all) => all.some((m) => m.order?.order_id === order.order_id)
        ? all.map((m) => (m.order?.order_id === order.order_id ? { ...m, order } : m))
        : [...all, { role: "genie", text: `Update on **${order.order_id}** from ${order.restaurant.name}.`, steps: [], order }]);
    };
    return () => source.close();
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [messages]);

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setBusy(true);
    setDraft("");
    setMessages((all) => [...all.map((m) => ({ ...m, confirm: undefined })), { role: "user", text, steps: [] }, { role: "genie", text: "", steps: [] }]);
    const update = (fn: (m: Message) => Message) => setMessages((all) => [...all.slice(0, -1), fn(all[all.length - 1])]);
    let spoken = "";
    try {
      await streamChat(text, (e) => {
        if (e.type === "text") { spoken += e.text; update((m) => ({ ...m, text: m.text + e.text })); }
        if (e.type === "tool_start") update((m) => ({ ...m, steps: [...m.steps, { id: e.id, name: e.name }] }));
        if (e.type === "tool_end") update((m) => ({ ...m, steps: m.steps.map((s) => (s.id === e.id ? { ...s, done: true, ok: e.ok, summary: e.summary, ms: e.ms } : s)) }));
        if (e.type === "cart") setCart(e.cart);
        if (e.type === "preview") { setCart(e.preview.cart); update((m) => ({ ...m, confirm: e.preview.cart.total })); }
        if (e.type === "confirm_again") update((m) => ({ ...m, confirm: e.total }));
        if (e.type === "order") update((m) => ({ ...m, order: e.order }));
        if (e.type === "done") update((m) => ({ ...m, engine: { llm: "chosen by the AI model", rules: "chosen by built-in rules", code: "run by code, no AI" }[e.metrics.engine as string] }));
        if (e.type === "error") update((m) => ({ ...m, text: m.text || e.message, failed: true }));
      });
      voice.speak(spoken);
    } catch (e) {
      update((m) => ({ ...m, text: (e as Error).message, failed: true }));
    }
    setBusy(false);
  }
  const submit = (e: FormEvent) => { e.preventDefault(); void send(draft); };

  return (
    <main className="chat">
      <div className="messages" role="log" aria-live="polite" aria-busy={busy}>
        {!messages.length && (
          <section className="empty">
            <h2>{greeting}</h2>
            <p>Name a dish, a mood or a budget. English and Hinglish both work.</p>
            <div className="ideas">{suggestions.map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}</div>
          </section>
        )}
        {messages.map((m, i) => (
          <article key={i} className={`${m.role} ${m.failed ? "failed" : ""}`}>
            {m.steps.length > 0 && <Trace steps={m.steps} live={busy && i === messages.length - 1} engine={m.engine} />}
            {(m.text || (busy && i === messages.length - 1)) && <p className="said">{m.text ? rich(m.text) : "Thinking…"}</p>}
            {m.confirm !== undefined && !busy && i === messages.length - 1 && (
              <div className="actions">
                <button className="primary" onClick={() => send("yes")}>Yes, place it for ₹{m.confirm}</button>
                <button onClick={() => send("no")}>Not yet</button>
              </div>
            )}
            {m.order && <Tracker order={m.order} />}
          </article>
        ))}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={submit}>
        <input aria-label="Message Genie" value={draft} maxLength={1000} onChange={(e) => setDraft(e.target.value)}
          placeholder={voice.listening ? "Listening…" : "Something spicy under ₹300, no peanuts"} />
        {voice.supported && <button type="button" aria-pressed={voice.listening} onClick={voice.toggle}>{voice.listening ? "Stop" : "Speak"}</button>}
        <button className="primary" disabled={busy || !draft.trim()}>Send</button>
      </form>
    </main>
  );
}

function Trace({ steps, live, engine }: { steps: Step[]; live: boolean; engine?: string }) {
  return (
    <details className="trace" open={live || undefined}>
      <summary>{live ? "Working on it" : `${steps.length} ${steps.length === 1 ? "step" : "steps"}${engine ? `, ${engine}` : ""}`}</summary>
      <ol>
        {steps.map((s) => (
          <li key={s.id} className={s.done && !s.ok ? "refused" : ""}>
            <strong>{s.done && !s.ok ? `Refused: ${STEP_NAMES[s.name]?.toLowerCase() ?? s.name}` : STEP_NAMES[s.name] ?? s.name}</strong> <code>{s.name}</code>
            <span>{s.done ? `${s.summary} (${s.ms} ms)` : "…"}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Tracker({ order }: { order: Order }) {
  const [error, setError] = useState("");
  const at = STAGES.indexOf(order.status);
  return (
    <section className="tracker" aria-label={`Order ${order.order_id}`}>
      <p><strong>{order.status === "CANCELLED" ? "Cancelled" : nice(order.status)}</strong> {order.order_id}, {order.restaurant.name}</p>
      {order.status !== "CANCELLED" && <ol>{STAGES.map((s, i) => <li key={s} className={i <= at ? "done" : ""} aria-current={i === at ? "step" : undefined}>{nice(s)}</li>)}</ol>}
      {order.can_cancel && <button className="plain" onClick={() => api(`/orders/${order.order_id}/cancel`, "POST").then(() => {}, (e) => setError(e.message))}>Cancel order</button>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
