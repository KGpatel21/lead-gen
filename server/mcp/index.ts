/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Claude MCP integration — mounts:
 *
 *   POST /mcp                                   Streamable-HTTP MCP endpoint (stateless)
 *   /.well-known/oauth-authorization-server     OAuth metadata          ┐
 *   /.well-known/oauth-protected-resource/mcp   Resource metadata       │ only when the public
 *   /authorize  /token  /register  /revoke      OAuth 2.1 endpoints     │ URL is https (or
 *   POST /mcp-oauth/login                       Portal sign-in form     ┘ localhost for dev)
 *
 *   GET/POST/DELETE /api/mcp/tokens             Personal access tokens (portal JWT auth)
 *
 * Add to Claude (phone, web, desktop): Settings → Connectors → Add custom
 * connector → URL https://<your-portal>/mcp → sign in with your portal login.
 */

import { Express, Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { PortalOAuthProvider, loginFormRouter } from "./oauthProvider";
import { registerPortalTools, TOOL_COUNT, McpCaller } from "./tools";
import { mcpStore, MCP_SCOPE } from "./store";
import { log } from "../observability/logger";
import { AuthenticatedRequest } from "../middleware/auth.middleware";
import { logAudit } from "../services/db.service";
import { createRateLimiter } from "../middleware/rateLimiter.middleware";

// Separate bucket from the web UI. Each Claude tool call is one /mcp request.
const mcpRateLimiter = createRateLimiter(240);

export const MCP_SERVER_INFO = { name: "outbound-ai-portal", version: "1.0.0" };

const INSTRUCTIONS = `You are operating the user's Outbound.AI cold-email portal.
- To act on a campaign by name, call find_campaign (or list_campaigns) first to get its id.
- "Run"/"start"/"launch" a campaign = start_campaign. "Stop for now" = pause_campaign. "Kill"/"abort" = cancel_campaign (irreversible: confirm first).
- Before deleting or cancelling anything, state exactly what will be affected and get the user's go-ahead unless they were explicit.
- Job applicants (people who applied to the hiring post on the website) live in the website's Google Sheet; sync_job_applicants pulls new ones into the "Job applicants" campaign. Then build a sequence (replace_sequence) and start_campaign to email them.
- Sales prospects: search_businesses / analyze_businesses find leads; add them to a campaign and start it. Replies land in list_replies (classified); check there to see who responded.
- Email by chat: list_inbox (unanswered='1') shows every email in the connected mailboxes; read_email for full text; send_reply / reply_to_many answer them from the user's Gmail, now or at a scheduled sendAt (ISO with +05:30 for India). send_email / send_emails_bulk write new personal emails (e.g. to job applicants). list_outbox shows what is scheduled/sent; cancel_scheduled_email / update_scheduled_email change it. Before sending more than a few emails, show the drafts and get a go-ahead unless the user already said to send.
- get_storage_status says where the data lives (Excel workbook, local database or server).
- For anything without a dedicated tool, call list_portal_endpoints and then portal_api_request.
- Report results briefly: what changed, ids, and counts.`;

export function publicBaseUrl(): URL | null {
  const raw = (process.env.MCP_PUBLIC_URL || process.env.APP_URL || process.env.PUBLIC_BASE_URL || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.pathname = "/";
    u.search = "";
    u.hash = "";
    return u;
  } catch {
    return null;
  }
}

function oauthAllowed(u: URL | null): boolean {
  if (!u) return false;
  return u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1";
}

export function buildMcpServer(caller: McpCaller): McpServer {
  const server = new McpServer(MCP_SERVER_INFO, { instructions: INSTRUCTIONS });
  registerPortalTools(server, caller);
  return server;
}

export function mountMcp(app: Express): void {
  const provider = new PortalOAuthProvider();
  const base = publicBaseUrl();
  const resourceUrl = base ? new URL("/mcp", base) : null;
  let resourceMetadataUrl: string | undefined;

  if (oauthAllowed(base)) {
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl: base!,
        baseUrl: base!,
        resourceServerUrl: resourceUrl!,
        scopesSupported: [MCP_SCOPE],
        resourceName: "Outbound.AI cold-email portal",
      })
    );
    app.use(loginFormRouter());
    resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl!);
    log.info({ issuer: base!.toString() }, "mcp: OAuth connector endpoints mounted");
  } else {
    log.warn(
      { appUrl: base?.toString() || null },
      "mcp: OAuth disabled — set APP_URL (or MCP_PUBLIC_URL) to your https:// portal URL. Personal tokens still work on /mcp."
    );
  }

  const bearer = requireBearerAuth({ verifier: provider, requiredScopes: [MCP_SCOPE], resourceMetadataUrl });

  app.post("/mcp", mcpRateLimiter, bearer, async (req: Request, res: Response) => {
    const extra = (req.auth?.extra || {}) as { userId?: string; workspaceId?: string };
    if (!extra.userId || !extra.workspaceId) {
      res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
      return;
    }
    const server = buildMcpServer({ userId: extra.userId, workspaceId: extra.workspaceId });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err: any) {
      log.error({ err: err?.message }, "mcp: request failed");
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  // Stateless server: no SSE stream / session to resume or delete.
  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  log.info({ tools: TOOL_COUNT() }, "mcp: endpoint mounted at /mcp");
}

// ---------------------------------------------------------------------------
// Personal access tokens — for Claude Code / Desktop configs and scripts that
// send a static "Authorization: Bearer obp_…" header.
// ---------------------------------------------------------------------------
export const McpTokenController = {
  async list(req: AuthenticatedRequest, res: Response): Promise<void> {
    const rows = await mcpStore.listForUser(req.user!.id);
    res.json({
      success: true,
      tokens: rows.map((t) => ({
        id: t.id,
        kind: t.kind === "refresh" ? "claude_connector" : "personal",
        label: t.label,
        createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt,
        expiresAt: t.expiresAt,
      })),
      mcpUrl: publicBaseUrl() ? new URL("/mcp", publicBaseUrl()!).toString() : null,
      oauthEnabled: oauthAllowed(publicBaseUrl()),
    });
  },

  async create(req: AuthenticatedRequest, res: Response): Promise<void> {
    const label = String(req.body?.label || "Personal token").slice(0, 80);
    const days = Number(req.body?.expiresInDays);
    const ttl = Number.isFinite(days) && days > 0 ? Math.min(days, 3650) * 86400 : null;
    const { token, row } = await mcpStore.issueToken({
      kind: "personal",
      clientId: "personal",
      userId: req.user!.id,
      workspaceId: req.workspaceId!,
      scopes: [MCP_SCOPE],
      ttlSeconds: ttl,
      label,
    });
    await logAudit(`MCP personal token created: ${label}`, "SECURITY", {
      userId: req.user!.id, userEmail: req.user!.email, ipAddress: req.ip,
    });
    res.status(201).json({
      success: true,
      token,
      id: row.id,
      label,
      expiresAt: row.expiresAt,
      note: "Copy this token now — it is shown only once.",
    });
  },

  async revoke(req: AuthenticatedRequest, res: Response): Promise<void> {
    const ok = await mcpStore.revokeById(req.params.id, req.user!.id);
    if (!ok) { res.status(404).json({ success: false, error: "Token not found." }); return; }
    await logAudit(`MCP token revoked: ${req.params.id}`, "SECURITY", {
      userId: req.user!.id, userEmail: req.user!.email, ipAddress: req.ip,
    });
    res.json({ success: true });
  },
};

