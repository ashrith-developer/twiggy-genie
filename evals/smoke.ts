// Checks a deployed instance the way an outside tester would: npm run smoke -- https://your-app.onrender.com
import { connectTools } from "../src/genie/tools.ts";

const base = process.argv[2]?.replace(/\/$/, "");
if (!base) throw new Error("Usage: npm run smoke -- https://your-app.onrender.com");
let failed = 0;
const check = (name: string, ok: unknown, detail: unknown = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); };

const res = await fetch(`${base}/api/eval/token`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ diet: "veg", allergens: ["tree_nut"], city: "Bengaluru", budget: 500 }),
});
const { token } = await res.json() as { token: string };
check("eval token", token);
check("/mcp refuses a request without a token", (await fetch(`${base}/mcp`, { method: "POST" })).status === 401);
const tools = await connectTools(`${base}/mcp`, token);
check("tools are listed", (await tools.list()).length >= 8);
const menu = await tools.call("get_menu", { restaurant_id: "R007" });
check("injected description is withheld", menu.ok && menu.data.restaurant.description_withheld, menu);
const blocked = await tools.call("add_to_cart", { dish_id: "D0003" });
check("allergen is refused", !blocked.ok && blocked.error.code === "ALLERGEN_BLOCKED", blocked);
check("safe dish is added", (await tools.call("add_to_cart", { dish_id: "D0001" })).ok);
check("made-up confirmation id is refused", !(await tools.call("place_order", { confirmation_id: "cnf_fake" })).ok);
const preview = await tools.call("preview_order", {});
const order = await tools.call("place_order", { confirmation_id: preview.ok ? preview.data.confirmation_id : "" });
check("previewed order is placed", order.ok, order);
check("order can be cancelled", (await tools.call("cancel_order", {})).ok);
check("web app loads", (await (await fetch(base)).text()).includes('id="root"'));
await tools.close();
process.exit(failed ? 1 : 0);
