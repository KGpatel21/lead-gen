/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * OAuth 2.1 authorization server for the Claude MCP connector.
 *
 * Flow (what happens when you add the connector in Claude):
 *   1. Claude registers itself (dynamic client registration → /register).
 *   2. Claude opens /authorize in a browser; we render a portal sign-in page.
 *   3. You sign in with your normal portal email + password.
 *   4. We redirect back to Claude with a one-time code (PKCE protected).
 *   5. Claude swaps the code for an access token (1h) + refresh token (90d).
 *
 * Personal tokens (minted in the portal under Settings → Claude / MCP) are
 * accepted by the same verifier, for clients that take a static header
 * (Claude Code, Claude Desktop config, scripts).
 */

import crypto from "crypto";
import express, { Request, Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { config } from "../config";
import { SecurityService } from "../services/security.service";
import { userRepository, workspaceRepository } from "../db/repositories";
import { logAudit } from "../services/db.service";
import { mcpStore, MCP_SCOPE } from "./store";

const ACCESS_TTL_S = 60 * 60;             // 1 hour
const REFRESH_TTL_S = 90 * 24 * 60 * 60;  // 90 days
const PERSONAL_FAR_FUTURE_S = 365 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Signed authorization request: the SDK has already validated client_id,
// redirect_uri, PKCE challenge and scopes by the time authorize() runs. We
// carry those validated values through the login form inside an HMAC-signed
// blob so the POST handler never has to trust raw form fields.
// ---------------------------------------------------------------------------
interface PendingAuth {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource?: string;
  exp: number;
}

function hmac(data: string): string {
  return crypto.createHmac("sha256", `${config.oauthStateSecret}::mcp`).update(data).digest("base64url");
}
function signPending(p: PendingAuth): string {
  const body = Buffer.from(JSON.stringify(p)).toString("base64url");
  return `${body}.${hmac(body)}`;
}
function verifyPending(blob: string): PendingAuth | null {
  const [body, sig] = String(blob || "").split(".");
  if (!body || !sig) return null;
  const expected = hmac(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PendingAuth;
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

const esc = (s: string) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function loginPage(opts: { pending: string; clientName: string; error?: string; email?: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Claude · Outbound.AI</title>
<style>
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#e2e8f0;padding:20px}
  .card{width:100%;max-width:380px;background:#111827;border:1px solid #1f2937;border-radius:14px;padding:28px}
  h1{font-size:20px;margin:0 0 6px}p{color:#94a3b8;font-size:14px;line-height:1.5;margin:0 0 18px}
  label{display:block;font-size:13px;color:#cbd5e1;margin:12px 0 6px}
  input{width:100%;padding:12px;border-radius:10px;border:1px solid #334155;background:#0b1220;color:#e2e8f0;font-size:16px}
  button{width:100%;margin-top:20px;padding:13px;border:0;border-radius:10px;background:#6366f1;color:#fff;font-size:16px;font-weight:600}
  .err{background:#450a0a;border:1px solid #7f1d1d;color:#fecaca;padding:10px 12px;border-radius:10px;font-size:13px;margin-bottom:8px}
  .scope{font-size:13px;background:#0b1220;border:1px solid #1f2937;border-radius:10px;padding:10px 12px;color:#cbd5e1}
</style></head>
<body><form class="card" method="post" action="/mcp-oauth/login" autocomplete="on">
  <h1>Connect ${esc(opts.clientName)}</h1>
  <p>Sign in to your Outbound.AI portal to let Claude manage it on your behalf.</p>
  ${opts.error ? `<div class="err">${esc(opts.error)}</div>` : ""}
  <div class="scope">Claude will be able to view, create, edit, run, pause and cancel campaigns, leads, mailboxes, templates and everything else in your workspace.</div>
  <input type="hidden" name="pending" value="${esc(opts.pending)}">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="username" value="${esc(opts.email || "")}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" required autocomplete="current-password">
  <button type="submit">Sign in &amp; allow</button>
</form></body></html>`;
}

// Simple brute-force guard on the login form: 10 attempts / 10 min / IP.
const loginAttempts = new Map<string, { n: number; reset: number }>();
function tooManyAttempts(ip: string): boolean {
  const now = Date.now();
  const e = loginAttempts.get(ip);
  if (!e || e.reset < now) {
    loginAttempts.set(ip, { n: 1, reset: now + 10 * 60_000 });
    if (loginAttempts.size > 5000) loginAttempts.clear();
    return false;
  }
  e.n++;
  return e.n > 10;
}

/** Verifies portal credentials; returns user + workspace or null. */
export async function verifyPortalCredentials(email: string, password: string) {
  const user = await userRepository.findByEmail(String(email || "").trim());
  if (!user || (user as any).deletedAt) return null;
  const hash = Buffer.from(SecurityService.hashPassword(String(password || ""), user.passwordSalt), "hex");
  const stored = Buffer.from(String(user.passwordHash || ""), "hex");
  if (stored.length !== hash.length || !crypto.timingSafeEqual(stored, hash)) return null;
  let workspaceId: string | undefined = (user as any).workspaceId;
  if (!workspaceId) workspaceId = (await workspaceRepository.findByUserId(user.id))[0]?.id;
  if (!workspaceId) workspaceId = (await workspaceRepository.getDefault())?.id;
  if (!workspaceId) return null;
  return { user, workspaceId };
}

class PgClientsStore implements OAuthRegisteredClientsStore {
  async getClient(clientId: string) {
    return mcpStore.getClient(clientId);
  }
  async registerClient(client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">) {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: `mcpcl-${crypto.randomUUID()}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    } as OAuthClientInformationFull;
    await mcpStore.saveClient(full);
    return full;
  }
}

export class PortalOAuthProvider implements OAuthServerProvider {
  private readonly _clients = new PgClientsStore();
  get clientsStore() {
    return this._clients;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending = signPending({
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes && params.scopes.length ? params.scopes : [MCP_SCOPE],
      resource: params.resource?.toString(),
      exp: Date.now() + 15 * 60_000,
    });
    res.status(200).type("html").send(loginPage({ pending, clientName: client.client_name || "Claude" }));
  }

  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = await mcpStore.findCode(code);
    if (!row) throw new InvalidGrantError("Invalid or expired authorization code");
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string
  ): Promise<OAuthTokens> {
    const row = await mcpStore.consumeCode(code);
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri mismatch");
    const scopes = String(row.scopes || MCP_SCOPE).split(" ").filter(Boolean);
    return this.issuePair(client.client_id, row.user_id, row.workspace_id, scopes, row.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const row = await mcpStore.findActiveToken(refreshToken, ["refresh"]);
    if (!row || row.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    const user = await userRepository.findById(row.userId);
    if (!user || (user as any).deletedAt) throw new InvalidGrantError("User no longer exists");
    // Rotate: the old refresh token is single-use.
    await mcpStore.revokeByHash(refreshToken);
    return this.issuePair(client.client_id, row.userId, row.workspaceId, row.scopes, row.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = await mcpStore.findActiveToken(token, ["access", "personal"]);
    if (!row) throw new InvalidTokenError("Invalid or expired token");
    void mcpStore.touch(row.id);
    const expiresAt = row.expiresAt
      ? Math.floor(row.expiresAt.getTime() / 1000)
      : Math.floor(Date.now() / 1000) + PERSONAL_FAR_FUTURE_S;
    return {
      token,
      clientId: row.clientId,
      scopes: row.scopes.length ? row.scopes : [MCP_SCOPE],
      expiresAt,
      resource: row.resource ? new URL(row.resource) : undefined,
      extra: { userId: row.userId, workspaceId: row.workspaceId, tokenId: row.id, kind: row.kind },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await mcpStore.revokeByHash(request.token);
  }

  private async issuePair(clientId: string, userId: string, workspaceId: string, scopes: string[], resource?: string | null): Promise<OAuthTokens> {
    const access = await mcpStore.issueToken({ kind: "access", clientId, userId, workspaceId, scopes, ttlSeconds: ACCESS_TTL_S, resource });
    const refresh = await mcpStore.issueToken({ kind: "refresh", clientId, userId, workspaceId, scopes, ttlSeconds: REFRESH_TTL_S, resource, label: "Claude connector" });
    return {
      access_token: access.token,
      token_type: "bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh.token,
      scope: scopes.join(" "),
    };
  }
}

/**
 * POST /mcp-oauth/login — handles the sign-in form rendered by authorize().
 */
export function loginFormRouter(): express.Router {
  const r = express.Router();
  r.post("/mcp-oauth/login", express.urlencoded({ extended: false, limit: "20kb" }), async (req: Request, res: Response) => {
    const pending = verifyPending(req.body?.pending);
    if (!pending) {
      res.status(400).type("html").send("<p>This sign-in link has expired. Go back to Claude and try connecting again.</p>");
      return;
    }
    const client = await mcpStore.getClient(pending.clientId);
    const clientName = client?.client_name || "Claude";
    const email = String(req.body?.email || "");
    if (tooManyAttempts(req.ip || "unknown")) {
      res.status(429).type("html").send(loginPage({ pending: req.body.pending, clientName, email, error: "Too many attempts. Wait a few minutes and try again." }));
      return;
    }
    const auth = await verifyPortalCredentials(email, String(req.body?.password || ""));
    if (!auth) {
      res.status(401).type("html").send(loginPage({ pending: req.body.pending, clientName, email, error: "Invalid email or password." }));
      return;
    }
    const code = await mcpStore.createCode({
      clientId: pending.clientId,
      userId: auth.user.id,
      workspaceId: auth.workspaceId,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      scopes: pending.scopes,
      resource: pending.resource,
    });
    await logAudit("Claude MCP connector authorized", "SECURITY", {
      userId: auth.user.id, userEmail: auth.user.email, ipAddress: req.ip, details: `client=${pending.clientId}`,
    });
    const target = new URL(pending.redirectUri);
    target.searchParams.set("code", code);
    if (pending.state) target.searchParams.set("state", pending.state);
    res.redirect(302, target.toString());
  });
  return r;
}
