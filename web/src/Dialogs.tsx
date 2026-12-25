import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, DIET_NAMES, nice, type Me } from "./api.ts";

export interface ProfileValues { city: string; address: string; diet: string; allergens: string[]; budget: number }

/** City, address, diet, allergens, budget: shared by sign-up and the profile dialog. */
export function ProfileFields({ value, set, options }: { value: ProfileValues; set: (v: ProfileValues) => void; options: Me["options"] }) {
  const toggle = (a: string) => set({ ...value, allergens: value.allergens.includes(a) ? value.allergens.filter((x) => x !== a) : [...value.allergens, a] });
  return (
    <>
      <div className="pair">
        <label>City
          <select value={value.city} onChange={(e) => set({ ...value, city: e.target.value })}>{options.cities.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <label>Usual budget (₹)
          <input type="number" min={50} max={100000} required value={value.budget || ""} onChange={(e) => set({ ...value, budget: Number(e.target.value) })} />
        </label>
      </div>
      <label>Delivery address
        <input value={value.address} maxLength={200} required placeholder="Flat, street, area" onChange={(e) => set({ ...value, address: e.target.value })} />
      </label>
      <label>Diet
        <select value={value.diet} onChange={(e) => set({ ...value, diet: e.target.value })}>{options.diets.map((d) => <option key={d} value={d}>{DIET_NAMES[d]}</option>)}</select>
      </label>
      <fieldset>
        <legend>Allergies. Genie never adds a dish that contains these.</legend>
        {options.allergens.map((a) => (
          <label key={a} className="tick"><input type="checkbox" checked={value.allergens.includes(a)} onChange={() => toggle(a)} />{nice(a)}</label>
        ))}
      </fieldset>
    </>
  );
}

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={close} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

export function ProfileDialog({ me, close, onSaved }: { me: Me; close: () => void; onSaved: () => void }) {
  const [value, set] = useState<ProfileValues>({ city: me.city, address: me.address, diet: me.diet, allergens: me.allergens, budget: me.budget });
  const [error, setError] = useState("");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try { await api("/me", "PUT", value); onSaved(); close(); } catch (err) { setError((err as Error).message); }
  };
  return (
    <Dialog title="Your food profile" close={close}>
      <form onSubmit={save}>
        <ProfileFields value={value} set={set} options={me.options} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions"><button className="primary">Save profile</button><button type="button" onClick={close}>Cancel</button></div>
      </form>
    </Dialog>
  );
}

export function ConnectDialog({ close }: { close: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const url = `${location.origin}/mcp`;
  const config = JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${token || "YOUR_TOKEN"}` } } } }, null, 2);
  return (
    <Dialog title="Use Twiggy in your assistant" close={close}>
      <p>Twiggy is an MCP server. Add it to Cursor, Claude Desktop or MCP Inspector and order from there. Your diet and allergies still apply.</p>
      <label>Server address<input readOnly value={url} onFocus={(e) => e.target.select()} /></label>
      {token
        ? <label>Cursor config (~/.cursor/mcp.json)<textarea readOnly rows={10} value={config} onFocus={(e) => e.target.select()} /></label>
        : <button className="primary" onClick={() => api("/me/mcp-token", "POST").then((r) => setToken(r.token), (e) => setError(e.message))}>Create my token</button>}
      {token && <p>Anyone with this token can order as you. It is shown once and lasts 30 days. The README has the Claude Desktop steps.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button onClick={close}>Close</button></div>
    </Dialog>
  );
}
