// Each test file gets its own in-memory Postgres and a real server on a random port.
process.env.PGLITE_DIR = "memory://";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";
process.env.LLM_API_KEY = "";
Object.assign(process.env, { SIM_ACCEPTED_S: "1", SIM_PREPARING_S: "2", SIM_OUT_S: "3", SIM_DELIVERED_S: "4" });
const { startApp } = await import("../src/app.ts");
const { connectTools } = await import("../src/genie/tools.ts");
const { chatTurn } = await import("../src/genie/agent.ts");
const { userFromToken } = await import("../src/auth.ts");

export async function boot() {
  const app = await startApp(0);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(app.url + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const token = async (profile: object): Promise<string> => (await (await post("/api/eval/token", profile)).json()).token;
  return {
    ...app, post, token,
    tools: async (profile: object) => connectTools(`${app.url}/mcp`, await token(profile)),
    /** A chat with a fresh user, using the rules planner. */
    async chat(profile: object) {
      const t = await token(profile);
      const tools = await connectTools(`${app.url}/mcp`, t);
      return {
        tools,
        say: async (text: string) => {
          const events: any[] = [];
          const out = await chatTurn(app.db, (await userFromToken(app.db, t))!, text, { mcpUrl: `${app.url}/mcp`, token: t, engine: "rules", emit: (e) => events.push(e) });
          return { ...out, events, order: events.find((e) => e.type === "order")?.order, preview: events.find((e) => e.type === "preview")?.preview };
        },
      };
    },
  };
}
export const veg = { diet: "veg", allergens: [], city: "Bengaluru", budget: 500 };
export const nonveg = { ...veg, diet: "nonveg" };
