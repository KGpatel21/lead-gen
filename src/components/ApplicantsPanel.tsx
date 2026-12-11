/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Settings card: pull job applicants from the website's Google Sheet into a
 * portal campaign so you can email each of them.
 */

import React, { useEffect, useState } from "react";
import { Users, RefreshCw } from "lucide-react";

interface Settings {
  sheetUrl: string | null;
  campaignName: string;
  autoSyncMinutes: number;
  lastSyncAt: string | null;
  lastSyncResult: string | null;
  fromEnv?: boolean;
}

export default function ApplicantsPanel() {
  const [s, setS] = useState<Settings | null>(null);
  const [url, setUrl] = useState("");
  const [campaignName, setCampaignName] = useState("Job applicants");
  const [minutes, setMinutes] = useState(15);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await fetch("/api/applicants/settings");
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
      setS(j.settings);
      setCampaignName(j.settings.campaignName);
      setMinutes(j.settings.autoSyncMinutes);
    } catch (e: any) {
      setMsg(e?.message);
    }
  };
  useEffect(() => { void load(); }, []);

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
    return j;
  };

  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await call("PUT", "/api/applicants/settings", { ...(url.trim() ? { sheetUrl: url.trim() } : {}), campaignName, autoSyncMinutes: minutes });
      setUrl("");
      await load();
      setMsg("Saved.");
    } catch (e: any) { setMsg(e?.message); } finally { setBusy(false); }
  };

  const sync = async () => {
    setBusy(true); setMsg(null);
    try {
      const j = await call("POST", "/api/applicants/sync");
      setMsg(`Added ${j.added} new applicant(s) to "${j.campaignName}" (${j.found} in the sheet).`);
      await load();
    } catch (e: any) { setMsg(e?.message); } finally { setBusy(false); }
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-3" id="applicants-panel">
      <h2 className="font-semibold text-sm text-slate-800 dark:text-slate-200 uppercase tracking-widest font-display flex items-center gap-2">
        <Users className="w-5 h-5 text-indigo-600 dark:text-indigo-400" /> Job applicants
      </h2>
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
        Your website keeps saving applications to the Google Sheet as before. The portal reads the Applications tab and adds new people to the
        “{s?.campaignName || campaignName}” campaign, so you can email them all and see who replied.
      </p>
      <div className="text-[11px] text-slate-600 dark:text-slate-400">
        Sheet link: {s?.sheetUrl ? <span className="break-all">{s.sheetUrl}</span> : <span className="text-amber-600">not set</span>}
        {s?.fromEnv ? " (from .env)" : ""}
        <br />Last sync: {s?.lastSyncAt ? `${new Date(s.lastSyncAt).toLocaleString()} — ${s.lastSyncResult}` : "never"}
      </div>
      <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Apps Script link (…/exec?action=applicants&key=…) or sheet CSV link"
        className="w-full text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2" />
      <div className="flex gap-2">
        <input value={campaignName} onChange={(e) => setCampaignName(e.target.value)} placeholder="Campaign name"
          className="flex-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2" />
        <label className="text-[11px] flex items-center gap-1 text-slate-500">
          every
          <input type="number" min={0} max={1440} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}
            className="w-16 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-2 py-2" />
          min
        </label>
      </div>
      <div className="flex gap-2">
        <button disabled={busy} onClick={save} className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-indigo-600 text-white disabled:opacity-50">Save</button>
        <button disabled={busy || !s?.sheetUrl} onClick={sync} className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-1 disabled:opacity-50">
          <RefreshCw className="w-3.5 h-3.5" /> Import now
        </button>
      </div>
      {msg && <p className="text-xs text-slate-700 dark:text-slate-300">{msg}</p>}
    </div>
  );
}
