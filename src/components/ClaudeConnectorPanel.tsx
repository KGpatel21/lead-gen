/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Settings card: connect Claude (MCP) to this portal.
 * Shows the connector URL and manages personal access tokens.
 */

import React, { useEffect, useState } from "react";
import { Bot, Copy, Trash2, Plus } from "lucide-react";

interface TokenRow {
  id: string;
  kind: "personal" | "claude_connector";
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export default function ClaudeConnectorPanel() {
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [mcpUrl, setMcpUrl] = useState<string>("");
  const [oauthEnabled, setOauthEnabled] = useState(false);
  const [label, setLabel] = useState("Claude Code");
  const [newToken, setNewToken] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await fetch("/api/mcp/tokens");
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setTokens(data.tokens || []);
      setMcpUrl(data.mcpUrl || `${window.location.origin}/mcp`);
      setOauthEnabled(!!data.oauthEnabled);
    } catch (e: any) {
      setError(e.message);
    }
  };

  useEffect(() => { void load(); }, []);

  const create = async () => {
    setBusy(true); setError(""); setNewToken("");
    try {
      const res = await fetch("/api/mcp/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setNewToken(data.token);
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    if (!window.confirm("Revoke this token? Anything using it will lose access immediately.")) return;
    const res = await fetch(`/api/mcp/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) setError("Could not revoke token.");
    await load();
  };

  const copy = (text: string) => { void navigator.clipboard?.writeText(text); };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4" id="claude-connector-card">
      <h2 className="font-semibold text-sm text-slate-800 dark:text-slate-200 uppercase tracking-widest font-display flex items-center gap-2">
        <Bot className="w-5 h-5 text-indigo-600 dark:text-indigo-400" /> Claude Connector (MCP)
      </h2>
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
        Control this portal from Claude on your phone or desktop: create, edit, start, pause and cancel campaigns, manage leads, mailboxes, templates and more.
      </p>

      <div className="space-y-1">
        <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Connector URL</span>
        <div className="flex items-center gap-2">
          <code className="flex-1 text-xs bg-slate-100 dark:bg-slate-800 rounded-lg px-3 py-2 break-all">{mcpUrl}</code>
          <button onClick={() => copy(mcpUrl)} className="p-2 rounded-lg border border-slate-200 dark:border-slate-700" title="Copy"><Copy className="w-4 h-4" /></button>
        </div>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          {oauthEnabled
            ? "In Claude: Settings → Connectors → Add custom connector → paste this URL → sign in with your portal login."
            : "OAuth sign-in is off until APP_URL is your https:// address. Personal tokens below still work."}
        </p>
      </div>

      <div className="space-y-2">
        <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Personal tokens (Claude Code / Desktop config)</span>
        <div className="flex gap-2">
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label"
            className="flex-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2" />
          <button onClick={create} disabled={busy}
            className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-bold px-3 py-2 rounded-lg flex items-center gap-1">
            <Plus className="w-3.5 h-3.5" /> New token
          </button>
        </div>
        {newToken && (
          <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-1">
            <p className="text-[11px] text-emerald-800 dark:text-emerald-300 font-semibold">Copy it now — it won't be shown again.</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-[11px] break-all">{newToken}</code>
              <button onClick={() => copy(newToken)} className="p-1.5 rounded border border-emerald-300"><Copy className="w-3.5 h-3.5" /></button>
            </div>
          </div>
        )}
        {error && <p className="text-[11px] text-rose-600">{error}</p>}
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center justify-between py-2 text-xs">
              <div>
                <div className="font-semibold">{t.label || (t.kind === "claude_connector" ? "Claude connector" : "Personal token")}</div>
                <div className="text-[10px] text-slate-500">
                  {t.kind === "claude_connector" ? "Connected via Claude" : "Personal"} · created {new Date(t.createdAt).toLocaleDateString()}
                  {t.lastUsedAt ? ` · last used ${new Date(t.lastUsedAt).toLocaleString()}` : ""}
                </div>
              </div>
              <button onClick={() => revoke(t.id)} className="p-1.5 rounded border border-slate-200 dark:border-slate-700 text-rose-600" title="Revoke">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </li>
          ))}
          {tokens.length === 0 && <li className="py-2 text-[11px] text-slate-500">No tokens or connections yet.</li>}
        </ul>
      </div>
    </div>
  );
}
