import { useState, type FormEvent } from "react";
import { api, type Me } from "./api.ts";
import { ProfileFields, type ProfileValues } from "./Dialogs.tsx";

// Same lists the server validates against.
const OPTIONS: Me["options"] = {
  cities: ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"], diets: ["veg", "jain", "eggetarian", "nonveg"],
  allergens: ["dairy", "gluten", "tree_nut", "soy", "egg", "peanut", "shellfish", "fish"], cuisines: [],
};

export function Welcome({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [profile, setProfile] = useState<ProfileValues>({ city: "Bengaluru", address: "", diet: "veg", allergens: [], budget: 500 });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await action(); onDone(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    const login = { email: form.email, password: form.password };
    void run(() => mode === "login" ? api("/auth/login", "POST", login) : api("/auth/signup", "POST", { ...login, name: form.name, ...profile }));
  };
  return (
    <main className="welcome">
      <section>
        <h1>Twiggy</h1>
        <p className="pitch">Say what you feel like eating. Genie finds it, checks it against your diet and allergies, and orders only when you say yes.</p>
        <button className="primary big" disabled={busy} onClick={() => run(() => api("/auth/demo", "POST"))}>Try it as a guest</button>
        <p>The guest is a vegetarian in Bengaluru with a peanut allergy. You can change that.</p>
      </section>
      <form onSubmit={submit} className="slip">
        <h2>{mode === "login" ? "Log in" : "Create an account"}</h2>
        {mode === "signup" && <label>Name<input name="name" required maxLength={40} autoComplete="name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={mode === "signup" ? 8 : 1} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
        {mode === "signup" && <ProfileFields value={profile} set={setProfile} options={OPTIONS} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{mode === "login" ? "Log in" : "Create account"}</button>
        <button type="button" className="plain" onClick={() => { setMode(mode === "login" ? "signup" : "login"); setError(""); }}>
          {mode === "login" ? "New here? Create an account" : "Have an account? Log in"}
        </button>
      </form>
    </main>
  );
}
