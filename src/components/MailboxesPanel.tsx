/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Mailboxes that SEND and READ (Gmail, Outlook, any SMTP+IMAP). These are
 * the accounts used for replies, scheduled one-off emails and campaign sends,
 * and their inboxes are synced so replies appear in the portal and for Claude.
 */

import React, { useEffect, useState } from "react";
import { Mail, Plus, Trash2, RefreshCw, Power, PlugZap, X } from "lucide-react";

interface Account {
  id: string; email: string; displayName?: string; provider: string; isActive: boolean; isHealthy: boolean;
  dailySendLimit: number; lastSyncAt?: string; lastError?: string;
}

const PRESETS: Record<string, { label: string; smtpHost: string; smtpPort: number; smtpSecure: boolean; imapHost: string; imapPort: number; help?: string }> = {
  gmail:   { label: "Gmail (app password)", smtpHost: "smtp.gmail.com", smtpPort: 465, smtpSecure: true, imapHost: "imap.gmail.com", imapPort: 993,
             help: "Use a Gmail app password (myaccount.google.com/apppasswords, needs 2-Step Verification), not your normal password." },
  outlook: { label: "Outlook / Microsoft 365", smtpHost: "smtp.office365.com", smtpPort: 587, smtpSecure: false, imapHost: "outlook.office365.com", imapPort: 993 },
  zoho:    { label: "Zoho Mail", smtpHost: "smtp.zoho.com", smtpPort: 587, smtpSecure: false, imapHost: "imap.zoho.com", imapPort: 993 },
  hostinger: { label: "Hostinger", smtpHost: "smtp.hostinger.com", smtpPort: 465, smtpSecure: true, imapHost: "imap.hostinger.com", imapPort: 993 },
  custom:  { label: "Other (enter servers)", smtpHost: "", smtpPort: 465, smtpSecure: true, imapHost: "", imapPort: 993 },
};

const input = "w-full text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2";

export default function MailboxesPanel() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState("gmail");
  const [f, setF] = useState({ email: "", displayName: "", password: "", smtpHost: "", smtpPort: 465, smtpSecure: true, imapHost: "", imapPort: 993, daily: 50 });

  const load = async () => {
    try {
      const res = await fetch("/api/email-accounts");
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
      setAccounts(j.data || j.accounts || []);
    } catch (e: any) { setMsg(e?.message); }
  };
  useEffect(() => { void load(); }, []);

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j?.success === false) throw new Error(j?.error || j?.message || `HTTP ${res.status}`);
    return j;
  };
  const run = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key); setMsg(null);
    try { const m = await fn(); if (m) setMsg(m); } catch (e: any) { setMsg(e?.message || String(e)); } finally { setBusy(null); void load(); }
  };

  const p = PRESETS[preset];
  const add = () => run("add", async () => {
    const smtpHost = preset === "custom" ? f.smtpHost : p.smtpHost;
    const imapHost = preset === "custom" ? f.imapHost : p.imapHost;
    if (!f.email || !f.password || !smtpHost) throw new Error("Email, password and SMTP server are required.");
    const j = await call("POST", "/api/email-accounts", {
      provider: "smtp", email: f.email.trim(), displayName: f.displayName || undefined, dailySendLimit: f.daily,
      smtpHost, smtpPort: preset === "custom" ? f.smtpPort : p.smtpPort, smtpSecure: preset === "custom" ? f.smtpSecure : p.smtpSecure,
      smtpUsername: f.email.trim(), smtpPassword: f.password,
      imapHost: imapHost || undefined, imapPort: preset === "custom" ? f.imapPort : p.imapPort, imapSecure: true, imapUsername: f.email.trim(),
    });
    setOpen(false);
    setF({ ...f, password: "" });
    const id = j.account?.id;
    if (id) {
      const t = await call("POST", `/api/email-accounts/${id}/test`).catch((e) => ({ message: e.message }));
      return `Added ${f.email}. Test: ${t?.test?.message || t?.message || "done"}`;
    }
    return `Added ${f.email}.`;
  });

  const connectGmail = () => run("oauth", async () => {
    const j = await call("GET", "/api/oauth/google/start");
    if (j.url) window.location.href = j.url;
  });

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-3 mb-8" id="mailboxes-panel">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-sm uppercase tracking-widest font-display flex items-center gap-2">
          <Mail className="w-5 h-5 text-indigo-600 dark:text-indigo-400" /> Mailboxes (send + read replies)
        </h2>
        <div className="flex gap-2">
          <button onClick={connectGmail} disabled={!!busy} className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-1">
            <PlugZap className="w-3.5 h-3.5" /> Connect Gmail (Google sign-in)
          </button>
          <button onClick={() => setOpen(true)} className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-indigo-600 text-white flex items-center gap-1">
            <Plus className="w-3.5 h-3.5" /> Add mailbox
          </button>
        </div>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Replies, scheduled emails and campaigns are sent from these. Their inboxes are checked for replies, which appear under Replies (and for Claude).
      </p>

      <ul className="divide-y divide-slate-100 dark:divide-slate-800">
        {accounts.map((a) => (
          <li key={a.id} className="py-2 flex items-center justify-between text-xs gap-2">
            <div className="min-w-0">
              <div className="font-semibold truncate">{a.displayName ? `${a.displayName} · ` : ""}{a.email}</div>
              <div className="text-[10px] text-slate-500">
                {a.provider} · {a.isActive ? "on" : "off"} · {a.isHealthy ? "healthy" : "needs attention"} · {a.dailySendLimit}/day
                {a.lastSyncAt ? ` · inbox checked ${new Date(a.lastSyncAt).toLocaleString()}` : ""}
                {a.lastError ? ` · ${a.lastError.slice(0, 80)}` : ""}
              </div>
            </div>
            <div className="flex gap-1 shrink-0">
              <button title="Test" disabled={!!busy} onClick={() => run(a.id + "t", async () => { const j = await call("POST", `/api/email-accounts/${a.id}/test`); return `${a.email}: ${j?.test?.message || "OK"}`; })}
                className="px-2 py-1 rounded border border-slate-200 dark:border-slate-700">Test</button>
              <button title="Check inbox now" disabled={!!busy} onClick={() => run(a.id + "s", async () => { await call("POST", `/api/email-accounts/${a.id}/sync-now`); return `Checking ${a.email} for new mail…`; })}
                className="p-1.5 rounded border border-slate-200 dark:border-slate-700"><RefreshCw className="w-3.5 h-3.5" /></button>
              <button title={a.isActive ? "Turn off" : "Turn on"} disabled={!!busy} onClick={() => run(a.id + "a", async () => { await call("POST", `/api/email-accounts/${a.id}/active`, { active: !a.isActive }); })}
                className={`p-1.5 rounded border border-slate-200 dark:border-slate-700 ${a.isActive ? "text-emerald-600" : "text-slate-400"}`}><Power className="w-3.5 h-3.5" /></button>
              <button title="Remove" disabled={!!busy} onClick={() => { if (window.confirm(`Remove ${a.email}?`)) void run(a.id + "d", async () => { await call("DELETE", `/api/email-accounts/${a.id}`); }); }}
                className="p-1.5 rounded border border-slate-200 dark:border-slate-700 text-rose-600"><Trash2 className="w-3.5 h-3.5" /></button>
            </div>
          </li>
        ))}
        {!accounts.length && <li className="py-2 text-[11px] text-slate-500">No mailbox yet. Add your Gmail to send and receive.</li>}
      </ul>

      {open && (
        <div className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-indigo-950/20 space-y-2">
          <div className="flex justify-between items-center">
            <span className="text-xs font-semibold">Add mailbox</span>
            <button onClick={() => setOpen(false)}><X className="w-4 h-4" /></button>
          </div>
          <select value={preset} onChange={(e) => setPreset(e.target.value)} className={input}>
            {Object.entries(PRESETS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          {p.help && <p className="text-[11px] text-slate-600 dark:text-slate-400">{p.help}</p>}
          <input className={input} placeholder="Email address" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <input className={input} placeholder="Name shown to recipients (e.g. Krutarth from Sparken)" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
          <input className={input} type="password" placeholder={preset === "gmail" ? "Gmail app password (16 letters)" : "Password"} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          {preset === "custom" && (
            <div className="grid grid-cols-3 gap-2">
              <input className={`${input} col-span-2`} placeholder="SMTP server" value={f.smtpHost} onChange={(e) => setF({ ...f, smtpHost: e.target.value })} />
              <input className={input} type="number" placeholder="Port" value={f.smtpPort} onChange={(e) => setF({ ...f, smtpPort: Number(e.target.value), smtpSecure: Number(e.target.value) === 465 })} />
              <input className={`${input} col-span-2`} placeholder="IMAP server (for replies)" value={f.imapHost} onChange={(e) => setF({ ...f, imapHost: e.target.value })} />
              <input className={input} type="number" placeholder="993" value={f.imapPort} onChange={(e) => setF({ ...f, imapPort: Number(e.target.value) })} />
            </div>
          )}
          <label className="text-[11px] flex items-center gap-2">Daily send limit
            <input className={`${input} w-20`} type="number" min={1} max={2000} value={f.daily} onChange={(e) => setF({ ...f, daily: Number(e.target.value) })} />
          </label>
          <button disabled={busy === "add"} onClick={add} className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">Add & test</button>
        </div>
      )}
      {msg && <p className="text-xs text-slate-700 dark:text-slate-300">{msg}</p>}
    </div>
  );
}
