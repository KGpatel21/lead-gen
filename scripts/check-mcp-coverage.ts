/**
 * Fails (exit 1) when a route in server/routes/api.routes.ts has neither a
 * dedicated Claude MCP tool nor an entry in GENERIC_ONLY below. Keeps the
 * Claude connector in step with the portal as new endpoints are added.
 *
 *   npx tsx scripts/check-mcp-coverage.ts
 */
import fs from "fs";
import path from "path";

process.env.JWT_SECRET ||= "coverage-check-only-not-a-real-secret-000000";
process.env.ENCRYPTION_KEY ||= "coverage-check-only-not-a-real-key-000000";
process.env.DATABASE_URL ||= "postgresql://x:x@127.0.0.1:1/x";
process.env.REDIS_URL ||= "redis://127.0.0.1:1";

// Reachable through portal_api_request (+ list_portal_endpoints) on purpose:
// aliases, OAuth callbacks/webhooks, dev-only or rarely used endpoints.
const GENERIC_ONLY = new Set<string>([
  "POST /auth/register", "POST /auth/login",
  "GET /smtp-accounts", "POST /smtp-accounts", "PUT /smtp-accounts/:", "DELETE /smtp-accounts/:", "POST /smtp-accounts/:/test",
  "GET /templates", "POST /templates",
  "POST /testing/clear-database",
  "GET /sender-identities", "POST /sender-identities", "POST /sender-identities/:/active", "DELETE /sender-identities/:",
  "GET /oauth/google/callback", "GET /oauth/microsoft/callback",
  "POST /billing/webhook",
  "GET /sync/oauth/google", "GET /sync/oauth/google/callback", "GET /sync/oauth/microsoft", "GET /sync/oauth/microsoft/callback",
  "GET /sync/accounts",
  "POST /campaign/:/pause", "POST /campaign/:/resume",
  "POST /campaigns/:/delete",
  "GET /campaigns/:/leads",
  "GET /knowledge/providers/embedding", "GET /knowledge-bases/:", "POST /knowledge-bases/:/files", "POST /knowledge-bases/:/search",
  "GET /signatures/:", "GET /signatures/:/versions", "GET /signatures/:/preview",
  "GET /prompts/:", "POST /prompts/:/duplicate",
  "GET /templates/v2", "POST /templates/v2", "PUT /templates/v2/:", "POST /templates/v2/:/duplicate", "POST /templates/v2/:/preview", "GET /templates/v2/:/history", "DELETE /templates/v2/:",
  "GET /mcp/tokens", "POST /mcp/tokens", "DELETE /mcp/tokens/:",
  "POST /storage/reload", "GET /storage/files/:",
]);

const norm = (m: string, p: string) => `${m.toUpperCase()} ${p.replace(/:\w+/g, ":").replace(/\{\w+\}/g, ":")}`;

async function main() {
  const { TOOLS } = await import("../server/mcp/tools");
  const src = fs.readFileSync(path.join(process.cwd(), "server", "routes", "api.routes.ts"), "utf8");
  const routes = [...src.matchAll(/router\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)].map((m) => norm(m[1], m[2]));
  const covered = new Set(TOOLS.map((t) => norm(t.method, t.path)));
  // list_campaign_leads covers GET /campaigns/:/leads; add_lead covers POST.
  const missing = [...new Set(routes)].filter((r) => !covered.has(r) && !GENERIC_ONLY.has(r));
  const stale = TOOLS.filter((t) => !routes.includes(norm(t.method, t.path))).map((t) => `${t.name} → ${norm(t.method, t.path)}`);
  if (missing.length) console.error("Routes with no MCP tool (add one to server/mcp/tools.ts or GENERIC_ONLY):\n  " + missing.join("\n  "));
  if (stale.length) console.error("MCP tools pointing at routes that no longer exist:\n  " + stale.join("\n  "));
  if (missing.length || stale.length) process.exit(1);
  console.log(`MCP coverage OK: ${routes.length} routes, ${TOOLS.length} dedicated tools.`);
  process.exit(0);
}
void main();
