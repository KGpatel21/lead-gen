// Read-only check that the Claude connector works end to end.
//   node scripts/mcp-smoke.mjs https://your-portal.example.com/mcp obp_yourPersonalToken
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url, token] = process.argv.slice(2);
if (!url || !token) {
  console.error("usage: node scripts/mcp-smoke.mjs <https://host/mcp> <personal token>");
  process.exit(2);
}
const client = new Client({ name: "mcp-smoke", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
const { tools } = await client.listTools();
console.log(`tools: ${tools.length}`);
for (const name of ["whoami", "list_campaigns", "get_dashboard"]) {
  const r = await client.callTool({ name, arguments: {} });
  console.log(`${r.isError ? "FAIL" : "ok  "} ${name}: ${r.content[0].text.slice(0, 120).replace(/\s+/g, " ")}`);
}
await client.close();
