/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Persistence for the Claude MCP integration: OAuth clients, authorization
 * codes and tokens. Every secret (code, access token, refresh token,
 * personal token) is stored as a SHA-256 hash, never in clear text.
 */

import crypto from "crypto";
import { pool } from "../db/pool";

export const MCP_SCOPE = "portal";

export type McpTokenKind = "access" | "refresh" | "personal";

export interface McpTokenRow {
  id: string;
  kind: McpTokenKind;
  clientId: string;
  userId: string;
  workspaceId: string;
  scopes: string[];
  label: string | null;
  resource: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
export const randomSecret = (prefix: string) => `${prefix}_${crypto.randomBytes(32).toString("base64url")}`;

function mapToken(r: any): McpTokenRow {
  return {
    id: r.id,
    kind: r.kind,
    clientId: r.client_id,
    userId: r.user_id,
    workspaceId: r.workspace_id,
    scopes: String(r.scopes || "").split(" ").filter(Boolean),
    label: r.label,
    resource: r.resource,
    expiresAt: r.expires_at ? new Date(r.expires_at) : null,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at) : null,
    revokedAt: r.revoked_at ? new Date(r.revoked_at) : null,
    createdAt: new Date(r.created_at),
  };
}

export const mcpStore = {
  // ---------------- clients ----------------
  async getClient(clientId: string): Promise<any | undefined> {
    const r = await pool.query("SELECT client_json FROM mcp_oauth_clients WHERE client_id = $1", [clientId]);
    return r.rows[0]?.client_json ?? undefined;
  },
  async saveClient(client: any): Promise<void> {
    await pool.query(
      `INSERT INTO mcp_oauth_clients (client_id, client_json) VALUES ($1, $2::jsonb)
       ON CONFLICT (client_id) DO UPDATE SET client_json = EXCLUDED.client_json`,
      [client.client_id, JSON.stringify(client)]
    );
  },

  // ---------------- authorization codes ----------------
  async createCode(input: {
    clientId: string; userId: string; workspaceId: string; codeChallenge: string;
    redirectUri: string; scopes: string[]; resource?: string | null;
  }): Promise<string> {
    const code = randomSecret("mcpc");
    await pool.query(
      `INSERT INTO mcp_oauth_codes
         (code_hash, client_id, user_id, workspace_id, code_challenge, redirect_uri, scopes, resource, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW() + INTERVAL '10 minutes')`,
      [sha256(code), input.clientId, input.userId, input.workspaceId, input.codeChallenge,
       input.redirectUri, input.scopes.join(" "), input.resource ?? null]
    );
    return code;
  },
  async findCode(code: string): Promise<any | null> {
    const r = await pool.query(
      "SELECT * FROM mcp_oauth_codes WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()",
      [sha256(code)]
    );
    return r.rows[0] ?? null;
  },
  /** Atomically marks the code used; returns the row only for the first caller (replay-safe). */
  async consumeCode(code: string): Promise<any | null> {
    const r = await pool.query(
      `UPDATE mcp_oauth_codes SET used_at = NOW()
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW() RETURNING *`,
      [sha256(code)]
    );
    return r.rows[0] ?? null;
  },

  // ---------------- tokens ----------------
  async issueToken(input: {
    kind: McpTokenKind; clientId: string; userId: string; workspaceId: string;
    scopes: string[]; ttlSeconds: number | null; label?: string | null; resource?: string | null;
  }): Promise<{ token: string; row: McpTokenRow }> {
    const prefix = input.kind === "personal" ? "obp" : input.kind === "refresh" ? "obr" : "oba";
    const token = randomSecret(prefix);
    const id = `mcpt-${crypto.randomUUID()}`;
    const r = await pool.query(
      `INSERT INTO mcp_tokens (id, token_hash, kind, client_id, user_id, workspace_id, scopes, label, resource, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10::int IS NULL THEN NULL ELSE NOW() + ($10::int * INTERVAL '1 second') END)
       RETURNING *`,
      [id, sha256(token), input.kind, input.clientId, input.userId, input.workspaceId,
       input.scopes.join(" "), input.label ?? null, input.resource ?? null, input.ttlSeconds]
    );
    return { token, row: mapToken(r.rows[0]) };
  },
  async findActiveToken(token: string, kinds: McpTokenKind[]): Promise<McpTokenRow | null> {
    const r = await pool.query(
      `SELECT * FROM mcp_tokens
       WHERE token_hash = $1 AND kind = ANY($2::text[]) AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [sha256(token), kinds]
    );
    return r.rows[0] ? mapToken(r.rows[0]) : null;
  },
  async touch(id: string): Promise<void> {
    await pool.query("UPDATE mcp_tokens SET last_used_at = NOW() WHERE id = $1", [id]).catch(() => {});
  },
  async revokeByHash(token: string): Promise<void> {
    await pool.query("UPDATE mcp_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL", [sha256(token)]);
  },
  async revokeRefreshChainFor(clientId: string, userId: string): Promise<void> {
    await pool.query(
      "UPDATE mcp_tokens SET revoked_at = NOW() WHERE client_id = $1 AND user_id = $2 AND kind IN ('access','refresh') AND revoked_at IS NULL",
      [clientId, userId]
    );
  },
  async listForUser(userId: string): Promise<McpTokenRow[]> {
    const r = await pool.query(
      `SELECT * FROM mcp_tokens WHERE user_id = $1 AND revoked_at IS NULL
         AND kind IN ('personal','refresh') AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC`,
      [userId]
    );
    return r.rows.map(mapToken);
  },
  async revokeById(id: string, userId: string): Promise<boolean> {
    const r = await pool.query(
      "UPDATE mcp_tokens SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING client_id, kind",
      [id, userId]
    );
    const row = r.rows[0];
    if (!row) return false;
    // Revoking an OAuth connection also kills its outstanding access tokens.
    if (row.kind === "refresh") await this.revokeRefreshChainFor(row.client_id, userId);
    return true;
  },
};
