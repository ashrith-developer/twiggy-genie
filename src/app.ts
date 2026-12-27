// Builds the whole service. Used by server.ts, the tests and the evals, so they all exercise the same code.
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import { openDb } from "./db.ts";
import { loadCatalog } from "./catalog.ts";
import { resumeOrders } from "./simulator.ts";
import { ensureTestLogins } from "./auth.ts";
import { mcpHandler } from "./mcp.ts";
import { apiRouter } from "./api.ts";

export async function startApp(port: number) {
  const db = await openDb();
  await loadCatalog(db);
  await resumeOrders(db);
  await ensureTestLogins(db);

  const app = express();
  app.set("trust proxy", 1); // one hosting proxy in front, so rate limits see the real client IP
  app.disable("x-powered-by");
  const server = app.listen(port);
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  const actualPort = (server.address() as AddressInfo).port;

  app.get("/healthz", (_req, res) => { res.json({ ok: true }); }); // for uptime pings; does not touch the database
  // Browser-based MCP clients need CORS. Safe to open: /mcp accepts bearer tokens only, never cookies.
  app.use("/mcp", (req, res, next) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*, Authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" });
    if (req.method === "OPTIONS") res.sendStatus(204); else next();
  });
  app.use(express.json({ limit: "100kb" }));
  app.all("/mcp", mcpHandler(db));
  app.use("/api", apiRouter(db, `http://127.0.0.1:${actualPort}/mcp`));

  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist));
    app.get("/{*path}", (_req, res) => { res.sendFile("index.html", { root: dist }); }); // client-side routes such as /g/CODE
  }
  return {
    db, port: actualPort, url: `http://127.0.0.1:${actualPort}`,
    async close() { server.closeAllConnections(); await new Promise((r) => server.close(r)); await db.close(); },
  };
}
