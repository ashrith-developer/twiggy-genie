import { config } from "./config.ts";
import { startApp } from "./app.ts";

const app = await startApp(config.port);
console.log(`Twiggy is up on port ${app.port}. Genie engine: ${config.llm.apiKey ? config.llm.model : "rules planner (no LLM_API_KEY)"}. Database: ${config.databaseUrl ? "DATABASE_URL" : "embedded PGlite"}.`);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => app.close().then(() => process.exit(0)));
