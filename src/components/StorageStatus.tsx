/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Where is my data right now?
 *  • StorageStatusPill — small badge in the sidebar (backend + database)
 *  • StoragePanel      — Settings card: details, save/reload, switch mode, downloads
 */

import React, { useCallback, useEffect, useState } from "react";
import { Database, FileSpreadsheet, HardDrive, Server, RefreshCw, Download, Save, AlertTriangle } from "lucide-react";
import { backend, backendReachability, session } from "../api/client";

export interface StorageInfo {
  mode: "excel" | "local" | "server";
  requestedMode: "excel" | "local" | "server";
  modeSource: string;
  label: string;
  location: string;
  healthy: boolean;
  fellBack: boolean;
  fallbackReason: string | null;
  lastError: string | null;
  excel: null | {
    file: string; lastSavedAt: string | null; lastLoadedAt: string | null; pendingChanges: boolean;
    locked: boolean; lastSaveError: string | null; sizeBytes: number | null;
  };
  views: { salesLeadsFile: string; applicantsFile: string; lastWrittenAt: string | null; lastError: string | null };
}

interface ModeOption { mode: StorageInfo["mode"]; label: string; available: boolean; note?: string }

const ICON = { excel: FileSpreadsheet, local: HardDrive, server: Server } as const;
const SHORT = { excel: "Excel", local: "Local DB", server: "Server DB" } as const;

function useStorage(pollMs = 30_000) {
  const [info, setInfo] = useState<StorageInfo | null>(null);
  const [modes, setModes] = useState<ModeOption[]>([]);
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (withCounts = false) => {
    try {
      const res = await fetch(`/api/storage${withCounts ? "?counts=1" : ""}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
      setInfo(j.storage);
      setModes(j.modes || []);
      if (j.counts) setCounts(j.counts);
      setError(null);
    } catch (e: any) {
      setError(e?.message || "Backend unreachable");
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);
  return { info, modes, counts, error, reload: load };
}

export function StorageStatusPill({ onOpen }: { onOpen?: () => void }) {
  const { info, error } = useStorage();
  const [reach, setReach] = useState<boolean | null>(backendReachability.get());
  useEffect(() => backendReachability.subscribe(setReach), []);
  const offline = reach === false || (!!error && !info);
  const Icon = info ? ICON[info.mode] : Database;
  const warn = !offline && info && (!info.healthy || info.fellBack || info.excel?.locked || info.excel?.lastSaveError);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={offline ? "Backend unreachable" : info ? `${info.label}\n${info.location}` : "Checking…"}
      className={`w-full text-left px-3 py-2 rounded-lg border text-[10px] leading-tight ${
        offline ? "border-rose-800 bg-rose-950/40 text-rose-300"
          : warn ? "border-amber-700 bg-amber-950/30 text-amber-200"
          : "border-slate-700 bg-slate-800/40 text-slate-300"
      }`}
      id="storage-status-pill"
    >
      <div className="flex items-center gap-1.5 font-semibold">
        <Icon className="w-3.5 h-3.5" />
        {offline ? "Backend offline" : info ? `Database: ${SHORT[info.mode]}` : "Checking database…"}
        {warn ? <AlertTriangle className="w-3 h-3" /> : null}
      </div>
      <div className="truncate opacity-80 mt-0.5">Backend: {backend.label()}</div>
    </button>
  );
}

const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—");

async function download(which: string, filename: string) {
  const res = await fetch(`/api/storage/files/${which}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error || `HTTP ${res.status}`);
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export function StoragePanel() {
  const { info, modes, counts, error, reload } = useStorage(15_000);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isAdmin = session.getUser()?.role === "ADMIN";

  useEffect(() => { void reload(true); }, [reload]);

  const act = async (fn: () => Promise<string | void>) => {
    setBusy(true); setMsg(null);
    try { const m = await fn(); if (m) setMsg(m); } catch (e: any) { setMsg(e?.message || String(e)); }
    finally { setBusy(false); void reload(true); }
  };

  const post = async (path: string, body?: unknown) => {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
    return j;
  };

  const switchTo = (mode: StorageInfo["mode"]) =>
    act(async () => {
      if (!window.confirm(`Switch the database to "${modes.find((m) => m.mode === mode)?.label}"?\n\nYour current data is copied over. The backend restarts.`)) return;
      const j = await post("/api/storage/switch", { mode, restart: true });
      return `${j.message} (${j.carriedRows} rows carried over)`;
    });

  const total = counts ? Object.values(counts).reduce((a: number, b: number) => a + b, 0) : null;

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4" id="storage-panel">
      <h2 className="font-semibold text-sm text-slate-800 dark:text-slate-200 uppercase tracking-widest font-display flex items-center gap-2">
        <Database className="w-5 h-5 text-indigo-600 dark:text-indigo-400" /> Where your data lives
      </h2>

      {error && !info && <p className="text-xs text-rose-600">Can't reach the backend ({backend.label()}): {error}</p>}

      {info && (
        <div className="space-y-2 text-xs">
          <div className="flex items-start gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            {React.createElement(ICON[info.mode], { className: "w-6 h-6 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" })}
            <div className="min-w-0">
              <div className="font-bold text-slate-900 dark:text-slate-100">
                Active: {info.label} {info.healthy ? <span className="text-emerald-600">● connected</span> : <span className="text-rose-600">● error</span>}
              </div>
              <div className="text-slate-500 break-all mt-0.5">{info.location}</div>
              <div className="text-slate-500 mt-0.5">Backend: {backend.label()}{total !== null ? ` · ${total.toLocaleString()} rows` : ""}</div>
            </div>
          </div>
          {info.fellBack && (
            <p className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
              The {info.requestedMode} database was unreachable at start-up, so the portal is running on Excel. {info.fallbackReason}
            </p>
          )}
          {info.excel && (
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400">
              <span>Last saved to Excel</span><span>{fmt(info.excel.lastSavedAt)}</span>
              <span>Loaded from Excel</span><span>{fmt(info.excel.lastLoadedAt)}</span>
              <span>Unsaved changes</span><span>{info.excel.pendingChanges ? "yes (saving…)" : "no"}</span>
              <span>File size</span><span>{info.excel.sizeBytes ? `${(info.excel.sizeBytes / 1024).toFixed(0)} KB` : "—"}</span>
            </div>
          )}
          {info.excel?.locked && (
            <p className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
              The workbook is open in Excel, so it can't be written. Your changes are safe in memory and are saved as soon as you close it.
            </p>
          )}
          {info.excel?.lastSaveError && !info.excel.locked && <p className="text-rose-600">Save error: {info.excel.lastSaveError}</p>}
        </div>
      )}

      {info?.mode === "excel" && (
        <div className="flex flex-wrap gap-2">
          <button disabled={busy} onClick={() => act(async () => { await post("/api/storage/save"); return "Saved to Excel."; })}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-1"><Save className="w-3.5 h-3.5" />Save now</button>
          {isAdmin && (
            <button disabled={busy} onClick={() => act(async () => { await post("/api/storage/reload"); return "Reloaded from the Excel file."; })}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" />Reload from Excel</button>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Excel files</div>
        <div className="flex flex-wrap gap-2">
          {[
            ["sales-leads", "sales-leads.xlsx", "Sales leads"],
            ["job-applicants", "job-applicants.xlsx", "Job applicants"],
            ["database", "outbound-db.xlsx", "Full database"],
          ].map(([which, file, label]) => (
            <button key={which} disabled={busy} onClick={() => act(async () => { await download(which, file); })}
              className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-1">
              <Download className="w-3.5 h-3.5" />{label}
            </button>
          ))}
        </div>
        {info && <p className="text-[10px] text-slate-500 break-all">Also kept up to date in {info.views.salesLeadsFile.replace(/[^\\/]+$/, "")} (last written {fmt(info.views.lastWrittenAt)})</p>}
      </div>

      {isAdmin && modes.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Switch database</div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {modes.map((m) => (
              <button key={m.mode} disabled={busy || !m.available || info?.mode === m.mode} onClick={() => switchTo(m.mode)}
                className={`text-left p-2.5 rounded-lg border text-xs disabled:opacity-60 ${info?.mode === m.mode ? "border-indigo-500 bg-indigo-50 dark:bg-indigo-950/30" : "border-slate-200 dark:border-slate-700"}`}>
                <div className="font-semibold flex items-center gap-1">{React.createElement(ICON[m.mode], { className: "w-3.5 h-3.5" })}{m.label}{m.mode === "excel" ? " (preferred)" : ""}</div>
                <div className="text-[10px] text-slate-500 mt-0.5">{info?.mode === m.mode ? "In use" : m.note || "Copies your data across, then restarts"}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {msg && <p className="text-xs text-slate-700 dark:text-slate-300">{msg}</p>}
    </div>
  );
}
