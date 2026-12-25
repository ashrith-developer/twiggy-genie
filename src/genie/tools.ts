// Genie is an ordinary MCP client: it reaches Twiggy only through /mcp, with the user's own token.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type ToolResult = { ok: true; data: any } | { ok: false; error: { code: string; message: string; [k: string]: any } };

export async function connectTools(mcpUrl: string, token: string) {
  const client = new Client({ name: "genie", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return {
    list: async () => (await client.listTools()).tools,
    async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text?: string }[])[0]?.text ?? "";
      if (!res.isError) return { ok: true, data: res.structuredContent };
      try {
        return { ok: false, error: JSON.parse(text).error };
      } catch {
        return { ok: false, error: { code: "BAD_ARGUMENTS", message: text.slice(0, 500) } }; // schema errors arrive as plain text
      }
    },
    close: () => client.close(),
  };
}
export type Tools = Awaited<ReturnType<typeof connectTools>>;
