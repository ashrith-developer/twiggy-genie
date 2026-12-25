// Every tunable number lives here so the rules are easy to find and explain.
const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

export const config = {
  port: num("PORT", 3000),
  databaseUrl: process.env.DATABASE_URL ?? "", // empty = embedded Postgres (PGlite)
  pgliteDir: process.env.PGLITE_DIR ?? "./.pgdata",
  production: process.env.NODE_ENV === "production",

  highValueLimit: 2000, // above this rupee total we ask a second time
  confirmationTtlMs: num("CONFIRMATION_TTL_MS", 10 * 60_000),
  maxQuantity: 20,
  sessionTtlMs: 30 * 24 * 3600_000,
  // The dataset's is_open flag decides whether a restaurant takes orders.
  // Set to "true" to also enforce open_hours against the current IST time.
  enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === "true",

  // Delivery ETA = prep time + road distance / speed
  roadFactor: 1.3, // roads are longer than a straight line
  riderKmph: 25,

  // Order simulator: seconds after placing at which each status is reached
  simulator: {
    ACCEPTED: num("SIM_ACCEPTED_S", 15),
    PREPARING: num("SIM_PREPARING_S", 60),
    OUT_FOR_DELIVERY: num("SIM_OUT_S", 120),
    DELIVERED: num("SIM_DELIVERED_S", 180),
  },

  // Any OpenAI-compatible provider: Gemini, Groq, OpenRouter...
  llm: {
    apiKey: process.env.LLM_API_KEY ?? "",
    baseUrl: process.env.LLM_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: process.env.LLM_MODEL ?? "gemini-3.5-flash-lite",
    priceIn: num("LLM_PRICE_IN", 0.3), // USD per 1M input tokens
    priceOut: num("LLM_PRICE_OUT", 2.5), // USD per 1M output tokens
    maxSteps: 8,
  },
};
