import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the API runs on port 3000 (npm run dev) and Vite forwards to it.
export default defineConfig({ plugins: [react()], server: { proxy: { "/api": "http://localhost:3000", "/mcp": "http://localhost:3000" } } });
