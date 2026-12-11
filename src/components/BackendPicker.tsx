/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Choose which backend the portal talks to: the one on this computer, one
 * on a server, or the same server that serves this page.
 */

import React, { useEffect, useState } from "react";
import { Server, Laptop, Globe, CheckCircle2, XCircle, Loader2 } from "lucide-react";
import { backend } from "../api/client";

type Choice = "this-pc" | "server" | "same";

function initialChoice(): { choice: Choice; serverUrl: string; port: string } {
  const b = backend.getBase();
  if (!b) return { choice: "same", serverUrl: "", port: "3000" };
  try {
    const u = new URL(b);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return { choice: "this-pc", serverUrl: "", port: u.port || "3000" };
  } catch { /* fallthrough */ }
  return { choice: "server", serverUrl: b, port: "3000" };
}

export default function BackendPicker({ compact = false }: { compact?: boolean }) {
  const init = initialChoice();
  const [choice, setChoice] = useState<Choice>(init.choice);
  const [serverUrl, setServerUrl] = useState(init.serverUrl);
  const [port, setPort] = useState(init.port);
  const [check, setCheck] = useState<{ state: "idle" | "checking" | "ok" | "fail"; detail?: string }>({ state: "idle" });

  const target = choice === "same" ? "" : choice === "this-pc" ? `http://localhost:${port || "3000"}` : serverUrl.trim();

  const test = async (base: string) => {
    setCheck({ state: "checking" });
    try {
      const res = await fetch(`${base}/health`, { cache: "no-store" });
      const j = await res.json();
      const db = j?.services?.storage ? ` · database: ${j.services.storage}` : "";
      setCheck({ state: res.ok ? "ok" : "fail", detail: res.ok ? `Backend is up${db}` : `HTTP ${res.status}` });
    } catch {
      setCheck({
        state: "fail",
        detail: choice === "this-pc"
          ? "Can't reach the backend on this computer. Start it with start-local.cmd, then try again."
          : "Can't reach that backend. Check the address and that it allows this site (CORS_ORIGINS).",
      });
    }
  };

  const apply = () => {
    if (choice === "server" && !/^https?:\/\//i.test(target)) {
      setCheck({ state: "fail", detail: "Enter the full address, e.g. https://api.example.com" });
      return;
    }
    backend.setBase(target);
    void test(target);
  };

  useEffect(() => { void test(backend.getBase()); /* eslint-disable-next-line */ }, []);

  const opt = (c: Choice, icon: React.ReactNode, title: string, sub: string) => (
    <button
      type="button"
      onClick={() => setChoice(c)}
      className={`flex-1 text-left p-2.5 rounded-lg border text-xs transition ${
        choice === c ? "border-blue-500 bg-blue-50 dark:bg-blue-950/30" : "border-slate-200 dark:border-slate-700"
      }`}
    >
      <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">{icon}{title}</div>
      {!compact && <div className="text-[10px] text-slate-500 mt-0.5">{sub}</div>}
    </button>
  );

  return (
    <div className="space-y-2" id="backend-picker">
      <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Backend</div>
      <div className="flex gap-2">
        {opt("this-pc", <Laptop className="w-3.5 h-3.5" />, "This computer", "Backend running on this PC")}
        {opt("server", <Server className="w-3.5 h-3.5" />, "Server", "Backend hosted online")}
        {opt("same", <Globe className="w-3.5 h-3.5" />, "This site", "Same server as the page")}
      </div>
      {choice === "this-pc" && (
        <input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} placeholder="3000"
          className="w-full text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2" aria-label="Port" />
      )}
      {choice === "server" && (
        <input value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="https://api.yourdomain.com"
          className="w-full text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-2" aria-label="Server address" />
      )}
      <div className="flex items-center gap-2">
        <button type="button" onClick={apply} className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900">
          Use this backend
        </button>
        <span className="text-[11px] flex items-center gap-1 text-slate-500">
          {check.state === "checking" && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {check.state === "ok" && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
          {check.state === "fail" && <XCircle className="w-3.5 h-3.5 text-rose-600" />}
          {check.detail || `Now: ${backend.label()}`}
        </span>
      </div>
    </div>
  );
}
